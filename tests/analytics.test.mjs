import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { createTimeline, decodeInput, timelineSnapshot } from '@winrisef/codex-session'
import {
  analyzeDetail,
  openSessionFile,
  createTraceReader,
  exportCommands,
  inspectEvent,
  inspectTrace,
  searchTrace,
  searchCompressed,
  searchFile,
  SearchCache,
  searchTools,
  usageBuckets,
  parseDetail,
  extractEvent,
  scanSessionCompression,
  prepare,
  verifyPrepared,
  defaults,
  previewEdit
} from '@winrisef/codex-session/audit'
import {
  sessionCard,
  usageBreakdown,
  priceCoverage,
  commandSources,
  commandStats,
  matchesCommandFilter,
  coverageKeys,
  emptyCoverage,
  sumCounts,
  commandRows,
  tokenEvidence,
  peakUsage,
  chartSamples,
  versionOf,
  matchesIdentity,
  editArchive,
  mediaRemoved,
  mergeFiles,
  filterFiles
} from '@winrisef/codex-session/analytics'

const raw = readFileSync(new URL('./fixtures/basic-rollout.jsonl', import.meta.url), 'utf8')
const file = (body = raw, mtime = 1) =>
  new File([zstdCompressSync(body)], 'test.jsonl.zst', { lastModified: mtime })
const catalog = {
  unitTokens: 1000000,
  models: { 'gpt-test': { rates: { input: 2, cachedInput: 1, cacheWriteInput: 2, output: 4 } } }
}

test('one-pass metadata and lineage across summary, follower and helper worker', async () => {
  const child = file(
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } } }
    }) + '\n'
  )
  const db = await createTimeline()
  try {
    const cards = []
    await db.importFiles(
      [
        { sourceId: 'c', input: child },
        { sourceId: 's', input: file() }
      ],
      {
        concurrency: 2,
        onFile(i, entry, report) {
          cards[i] = sessionCard({ key: entry.id, file: i ? file() : child }, entry, report)
        }
      }
    )
    assert.equal(cards[0].parentId, 'root')
    assert.equal(cards[0].scope, 'possibly-inherited')
    assert.ok(matchesIdentity(cards[0], 'ROOT'))
    assert.equal(cards[1].sessionId, 'synthetic-session')
    const follow = db.follow('live')
    const { report } = timelineSnapshot('live', await follow.append(0, child))
    assert.equal(report.parentId, 'root')
    follow.dispose()
  } finally {
    db.dispose()
  }
})
test('step reconciliation, peak context and downsampling preserve extrema', async () => {
  const { result } = await analyzeDetail(file())
  const first = { ...result.tokenUsage.samples[0], total: 900, contextWindow: 8000 }
  const last = { ...first, total: 100, contextWindow: 500 }
  assert.deepEqual(peakUsage([first, last], 500), { peak: 900, window: 8000 })
  assert.deepEqual(tokenEvidence([first, last], 950), { steps: 1000, conflict: true, total: 1000 })
  const points = chartSamples(Array.from({ length: 2001 }, (_, i) => (i === 511 ? first : last))).map(
    (p) => p.request
  )
  assert.ok(points.length <= 1000 && points.includes(512))
  assert.deepEqual([points[0], points.at(-1)], [1, 2001])
})
test('price only reconciled model steps and filter by step, without assuming a catalog', async () => {
  const db = await createTimeline()
  try {
    const source = file()
    const { entry, report } = timelineSnapshot('s', await db.analyze(source))
    const card = sessionCard({ file: source, key: 's' }, entry, report)
    const mixed = {
      ...entry,
      samples: [...entry.samples, { ...entry.samples[0], model: undefined, cwd: '/other' }],
      total: 300
    }
    const rows = usageBuckets(mixed, { ...card, tokens: 300, recordedTokens: 300 }, catalog)
    const index = new Map([['s', rows]])
    const totals = usageBreakdown(index, ['s'], {}).total
    assert.partialDeepStrictEqual(totals, { steps: 2, priced: 1, tokens: 300 })
    assert.ok(totals.cost > 0)
    assert.deepEqual(priceCoverage(rows), { priced: 1, cost: totals.cost })
    assert.equal(usageBreakdown(index, ['s'], { model: 'gpt-test', projectKey: 'c:/demo' }).total.tokens, 150)
    assert.equal(usageBreakdown(index, ['s'], { dateFrom: '2026-01-04' }).total.steps, 0)
    for (const override of [{ scope: 'possibly-inherited' }, { complete: false }, { tokens: 151 }]) {
      assert.equal(usageBuckets(entry, { ...card, ...override }, catalog)[0].priced, 0)
    }
    assert.equal(usageBuckets(entry, card)[0].priced, 0)
  } finally {
    db.dispose()
  }
})
for (const [mode, first, next] of [
  ['messages', '示例', '文件'],
  ['tools', 'echo', 'HELLO'],
  ['files', 'hello', 'DEMO\\hello']
]) {
  test('bounded cross-file index: ' + mode, async () => {
    const source = file(),
      cache = new SearchCache()
    const run = (query, key = 'a', input = source) => searchFile({ file: input, query, mode }, { key, cache })
    const expected = await searchFile({ file: source, query: next, mode })
    let reads = 0
    const stream = source.stream.bind(source)
    source.stream = () => {
      reads++
      return stream()
    }
    assert.ok((await run(first)).count)
    const n = reads
    assert.ok(n > 0)
    assert.deepEqual(await run(next), expected)
    assert.equal(reads, n)
    await run(next, 'b')
    assert.ok(reads > n)
    cache.prune(new Set([versionOf('b', source)]))
    const previous = reads
    await run(next)
    assert.ok(reads > previous)
    assert.equal((await run(first, 'a', file('{"type":"session_meta","payload":{}}', 2))).count, 0)
    cache.clear()
  })
}
test('message and tool search preserves physical lines across BOM, mirrors and large attachments', async () => {
  const cache = new SearchCache()
  const rows = [
    { type: 'event_msg', payload: { type: 'user_message', message: '用户提问' } },
    { type: 'compacted', payload: { replacement_history: [{ type: 'message', text: 'hidden' }] } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Hello' },
          { type: 'input_image', text: 'hidden', image_url: 'x'.repeat(2 * 1024 ** 2) },
          { type: 'output_text', text: '世界' }
        ]
      }
    },
    { type: 'event_msg', payload: { type: 'agent_message', message: '世界' } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: 'hidden' } }
  ]
  const input = file('\ufeff' + rows.map((r) => JSON.stringify(r)).join('\r\n\r\n'))
  for (const query of ['HELLO', 'hidden', '世界', 'hello\n世界', '用户']) {
    const task = { file: input, query, mode: 'messages' }
    assert.deepEqual(await searchFile(task, { cache }), await searchFile(task))
  }
  const fallback = file(
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fallback' } }).replaceAll(
      'message',
      'm\\u0065ssage'
    )
  )
  assert.equal(
    (await searchFile({ file: fallback, mode: 'messages', query: 'fallback' }, { cache: new SearchCache() }))
      .count,
    1
  )
  const bytes = new TextEncoder().encode(
    'x'.repeat(1024 * 1024 + 1) + '\n' + raw.replace('echo hello', '中文')
  )
  async function* chunks() {
    for (let i = 0; i < bytes.length; i += 83) yield bytes.subarray(i, i + 83)
  }
  assert.deepEqual(await searchTools(chunks(), '中文'), { count: 1, skipped: 1, lines: [6] })
  const small = new SearchCache(256),
    errors = file('{"type":"event_msg","payload":{"type":"error","message":"failed"}}\n'.repeat(30))
  for (let i = 0; i < 2; i++) {
    const result = await searchFile({ file: errors, mode: 'tools', query: 'failed' }, { cache: small })
    assert.equal(result.count, 30)
    assert.equal(result.lines.length, 20)
  }
  assert.equal(small.get(small.indexKey('tools', errors.name, errors)), undefined)
})
for (const [ext, encode] of [
  ['', (v) => v],
  ['.gz', gzipSync],
  ['.zst', zstdCompressSync]
]) {
  test('stream inspection, command export and archive source ' + ext, async () => {
    const body = Buffer.from(
      '\ufeff' +
        raw.replaceAll('\n', '\r\n') +
        JSON.stringify({ type: 'compacted', payload: { replacement_history: ['a'.repeat(4500000)] } }) +
        '\n'
    )
    const input = new File([encode(body)], 'x.jsonl' + ext)
    const { result } = await analyzeDetail(input)
    const { snapshot, result: baseline } = await parseDetail(input)
    assert.deepEqual(result, baseline)
    assert.deepEqual(Buffer.from(await (await openSessionFile(input)).arrayBuffer()), body)
    const event = result.trajectory.find((e) => e.refs.length > 1 && e.tool)
    assert.ok(event)
    const expected = await inspectTrace(snapshot, event)
    assert.deepEqual(await inspectEvent(input, event), expected)
    async function* chunks() {
      for (let i = 0; i < body.length; i += 7) yield body.slice(i, i + 7)
    }
    const selected = await extractEvent(chunks(), event)
    assert.deepEqual(await inspectTrace(selected.file, selected.event), expected)
    const reader = createTraceReader(input)
    assert.deepEqual(await reader.search('hello'), await searchTrace(snapshot, 'hello'))
    reader.dispose()
    await assert.rejects(reader.search('hello'))
    const commands = await exportCommands(input, commandSources(result.activity.tools))
    assert.ok(commands.some((c) => c.includes('hello')))
    assert.equal(
      commandRows(result.processes).rows.length,
      result.processes.flatMap((p) => p.analysis.commands).length
    )
  })
}
test('line numbers survive split search and archive edits respect a kept attachment', async () => {
  const body = raw.trimEnd() + '\n\n' + raw.trimEnd()
  const expected = await searchTrace(new File([body], 'x.jsonl'), 'hello')
  assert.ok(expected.length > 1)
  assert.deepEqual(await searchCompressed(decodeInput(file(body)), 'hello', undefined, 120), expected)
  const input = new File([raw], 'x.jsonl')
  const baseline = (await analyzeDetail(input)).result
  const scan = await scanSessionCompression(input),
    cache = new Map(),
    signal = new AbortController().signal
  const edits = { plan: new Map(), keep: new Map(), options: defaults }
  const prepared = await prepare(input, scan, edits, cache, signal)
  assert.ok(
    (
      await verifyPrepared(baseline, input, prepared.blob, scan.rows, edits, cache, { catalog, signal })
    ).every((c) => c.equal)
  )
  const preview = await previewEdit(input, scan.rows[0])
  assert.equal(preview.before, preview.after)
  const entry = { sequence: 1, actions: ['record', 'inline-media'], media: [{ type: 'image/png' }] }
  const plan = editArchive(edits, [entry], { rule: 'record', enabled: true })
  assert.deepEqual(mediaRemoved(entry, plan.plan.get(1)), [true])
  assert.equal(editArchive(plan, [entry], { preserve: true }).plan.size, 0)
  assert.equal(edits.plan.size, 0)
})
test('same paths are used in file evidence and directory search', async () => {
  const input = file(raw.replace('echo hello', 'cat src/example.ts'))
  const { result } = await analyzeDetail(input)
  const files = mergeFiles(result.fileAudit)
  assert.ok(filterFiles(files, 'reads', 'example.ts', 'all').length)
  const run = (query) => searchFile({ file: input, query, mode: 'files' })
  assert.ok((await run('src/example.ts')).lines.includes(5))
  assert.ok((await run('HELLO.TXT')).count > 0)
})

test('never infer across an absent response turn, a blank line, or conflicting evidence', async () => {
  const ctx = { type: 'turn_context', payload: { turn_id: 'x', model: 'test' } }
  const resp = {
    type: 'token_usage_record',
    payload: { turn_id: 'x', response_id: 'r', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } }
  }
  const compact = { type: 'compacted', payload: {} }
  for (const rows of [
    [ctx, resp, '', compact],
    [ctx, { ...resp, payload: { ...resp.payload, turn_id: undefined } }, compact],
    [ctx, resp, compact, { ...ctx, payload: { turn_id: 'x', model: 'other' } }]
  ]) {
    const input = rows.map((r) => (r === '' ? '' : JSON.stringify(r))).join('\n')
    const audit = await analyzeDetail(new File([input], 'test.jsonl'))
    assert.equal(audit.inferredModels.size, 0)
    assert.equal(audit.result.tokenUsage.total.total, 4)
  }
})

test('bounded message projection handles escaped names, end of input and budget exhaustion in a single pass', async () => {
  const body = JSON.stringify({
    type: 'event_msg',
    payload: { type: 'user_message', message: '🦀示例'.repeat(500) }
  }).replaceAll('message', 'mess\\u0061ge')
  for (const budget of [128, 65536]) {
    const input = file('\ufeff' + body + '\r\n\n' + body)
    let reads = 0
    const stream = input.stream.bind(input)
    input.stream = () => {
      reads++
      return stream()
    }
    const cache = new SearchCache(budget)
    for (const query of ['示例', '🦀']) {
      const result = await searchFile({ file: input, query, mode: 'messages' }, { cache })
      assert.deepEqual(result, { lines: [1, 3], count: 2, skipped: 0 })
    }
    assert.equal(reads, budget === 128 ? 2 : 1)
  }
})

test('stream search does not join fields across chunks and releases blocked input on cancellation', async () => {
  const controller = new AbortController()
  let release, started
  const ready = new Promise((resolve) => {
    started = resolve
  })
  const pending = new Promise((resolve) => {
    release = resolve
  })
  async function* chunks() {
    yield Buffer.from(raw)
    started()
    await pending
  }
  const task = searchCompressed(chunks(), 'hello', controller.signal)
  await ready
  controller.abort()
  try {
    await assert.rejects(task, { code: 'ABORTED' })
  } finally {
    release()
  }
})

test('usage groups preserve order, aliases and long rates while invalidating a whole model', () => {
  const price = {
    unitTokens: 1,
    models: {
      a: {
        aliases: ['alias'],
        rates: { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 2 },
        longContext: {
          minInputTokens: 10,
          rates: { input: 2, cachedInput: 0, cacheWriteInput: 0, output: 3 }
        }
      }
    }
  }
  const sample = {
    input: 10,
    cachedInput: 2,
    cacheWriteInput: 1,
    output: 1,
    total: 11,
    model: 'alias',
    cwd: 'a'
  }
  const entry = {
    samples: [
      sample,
      { ...sample, model: 'a' },
      { ...sample, cwd: 'b', cachedInput: 10 },
      { ...sample, model: 'a', cwd: 'b' }
    ]
  }
  const card = { scope: 'session', tokens: 44, recordedTokens: 44, complete: true }
  const rows = usageBuckets(entry, card, price)
  assert.deepEqual(
    rows.map((b) => [b.project, b.model, b.steps, b.priced, b.cost]),
    [
      ['a', 'alias', 1, 0, 0],
      ['a', 'a', 1, 1, 17],
      ['b', 'alias', 1, 0, 0],
      ['b', 'a', 1, 1, 17]
    ]
  )
})

test('concurrent directory searches release only the aborted job and never publish partial rows', async () => {
  const cache = new SearchCache(65536)
  const event = JSON.stringify({ type: 'event_msg', payload: { type: 'error', message: 'partial' } }) + '\n'
  const bad = new File([event + event], 'pending.jsonl'),
    good = file(event)
  const controller = new AbortController()
  let resolve,
    stopped = false
  const ready = new Promise((r) => {
    resolve = r
  })
  const original = bad.stream.bind(bad)
  bad.stream = () =>
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(event))
        resolve()
      },
      cancel() {
        stopped = true
      }
    })
  const pending = searchFile(
    { file: bad, query: 'partial', mode: 'tools' },
    { key: 'stalled', cache, signal: controller.signal }
  )
  await ready
  const completed = await searchFile({ file: good, query: 'partial', mode: 'tools' }, { key: 'done', cache })
  assert.equal(completed.count, 1)
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  assert.equal(stopped, true)
  assert.equal(cache.get(cache.indexKey('tools', 'stalled', bad)), undefined)
  bad.stream = original
  assert.equal(
    (await searchFile({ file: bad, query: 'partial', mode: 'tools' }, { key: 'stalled', cache })).count,
    2
  )
  good.stream = () => {
    throw Error('completed index was lost')
  }
  assert.deepEqual(
    await searchFile({ file: good, query: 'PARTIAL', mode: 'tools' }, { key: 'done', cache }),
    completed
  )
  cache.clear()
})

test('escaped role and event type spellings are consistent across collection search and conversation pages', async () => {
  const raw =
    '{"type":"event_msg","payload":{"type":"user_mess\\u0061ge","message":"你好🌏"}}\n' +
    '{"type":"response_item","payload":{"type":"function_c\\u0061ll","name":"read_file","input":{"path":"文档.rs"}}}'
  const data = file(raw)
  const reader = await import('../dist/audit/index.js')
  const messages = []
  for await (const page of reader.conversationPages(decodeInput(data), 5, 1)) messages.push(...page.messages)
  assert.deepEqual(messages, [{ line: 1, role: 'user', text: '你好🌏' }])
  assert.deepEqual(await searchFile({ file: data, mode: 'tools', query: '文档.rs' }), {
    count: 1,
    skipped: 0,
    lines: [2]
  })
})

test('overlapping and repeated references are independent of compressed stream chunk boundaries', async () => {
  const event = {
    refs: [
      [8, 12],
      [1, 6],
      [4, 10],
      [1, 6]
    ].map(([byteStart, byteEnd], i) => ({ line: i + 1, byteStart, byteEnd }))
  }
  const source = Buffer.from('0123456789abc')
  async function* parts(width) {
    const next = Buffer.alloc(width)
    for (let i = 0; i < source.length; i += width) {
      const n = source.copy(next, 0, i, i + width)
      yield next.subarray(0, n)
    }
  }
  for (const width of [1, 2, 5, 9, 13]) {
    const selected = await extractEvent(parts(width), event)
    assert.equal(await selected.file.text(), '123451234545678989ab')
    for (const [i, ref] of selected.event.refs.entries()) {
      const original = event.refs[i]
      assert.equal(ref.line, original.line)
      assert.equal(
        await selected.file.slice(ref.byteStart, ref.byteEnd).text(),
        source.toString('utf8', original.byteStart, original.byteEnd)
      )
    }
  }
  for (const byteEnd of [-1, NaN, Number.MAX_SAFE_INTEGER + 1, 0.5, 999]) {
    await assert.rejects(extractEvent(parts(3), { refs: [{ byteStart: 0, byteEnd }] }), {
      code: 'INPUT_READ'
    })
  }
  await assert.rejects(
    extractEvent(parts(3), { refs: Array(2).fill({ byteStart: 0, byteEnd: (256 << 20) + 1 }) }),
    { code: 'RESOURCE_LIMIT' }
  )
})

test('usage pages require recorded evidence, retain unattributed gaps and invalidate conflicting totals', () => {
  const sample = { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 1, total: 2, model: 'gpt-test' }
  const samples = Array(1025).fill(sample)
  const entry = { cwd: 'C:\\Demo', samples }
  const card = { complete: true, scope: 'session' }
  for (const total of [undefined, 2048, 2050, 2200]) {
    const [group] = usageBuckets(entry, { ...card, tokens: total, recordedTokens: total }, catalog)
    assert.equal(group.project, 'c:/demo')
    assert.equal(group.tokens, 2050)
    assert.equal(group.steps, 1025)
    assert.equal(group.priced, total >= 2050 ? 1025 : 0)
  }
})

test('inspection validates whole references and truncates at character boundaries', async () => {
  const limit = 256 * 1024
  const prefix = 'x'.repeat(limit - 1)
  const text = prefix + '🌏'
  const input = new File([text], 'trace.jsonl')
  const ref = { line: 1, byteStart: 0, byteEnd: input.size }
  const event = { kind: 'compact', refs: [ref], resolvedInput: text }
  const inspected = await inspectTrace(input, event)
  assert.ok(inspected.raw === prefix + '\n… 内容过长，已截断')
  assert.ok(inspected.input === inspected.raw)
  for (const invalid of [
    { byteStart: -1 },
    { byteStart: 0.5 },
    { byteEnd: input.size + 1 },
    { byteEnd: NaN }
  ])
    await assert.rejects(inspectTrace(input, { ...event, refs: [{ ...ref, ...invalid }] }), {
      code: 'INPUT_READ'
    })
})

test('visible commands and process outcomes are distinct with or without shell parsing', async () => {
  const rows = [{ type: 'session_meta', payload: { cwd: '/demo' } }]
  for (const [i, cmd] of ['git status; cargo test', 'cd .', 'cat c.txt', 'npm test', 'ls'].entries()) {
    const call_id = 'c' + i
    rows.push({
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) }
    })
    if (i < 4)
      rows.push({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id,
          output: 'Process exited with code ' + (i % 2) + '\nFinal output:\nabc'
        }
      })
  }
  const source = file(rows.map((r) => JSON.stringify(r)).join('\r\n\r\n'))
  for (const shell of [true, false]) {
    const detail = await analyzeDetail(source, { shell })
    assert.deepEqual(detail.commandStats, commandStats(detail.result.processes))
    assert.deepEqual(
      detail.commandStats,
      shell ? { count: 3, successful: 1, failed: 1 } : { count: 0, successful: 2, failed: 2 }
    )
  }
  const hidden = await analyzeDetail(file(raw.replace('echo hello', 'cat c.txt')))
  assert.deepEqual(hidden.commandStats, { count: 0, successful: 0, failed: 0 })
  assert.equal(hidden.result.fileAudit.reads[0].path, 'C:/demo/c.txt')
})

test('directory file pages use physical line numbers and both sides of a move', async () => {
  const rows = [{ type: 'turn_context', timestamp: '2026-01-01 12:34:56', payload: { cwd: '/repo' } }]
  for (let i = 0; i < 517; i++)
    rows.push({
      type: 'event_msg',
      payload: {
        type: 'patch_apply_end',
        success: true,
        changes: {
          ['src/old' + i + '.ts']: {
            type: 'update',
            move_path: 'lib/next' + i + '.ts',
            unified_diff: '-one\n+two'
          }
        }
      }
    })
  const source = file(rows.map((r) => JSON.stringify(r)).join('\n\n'))
  const cache = new SearchCache(1 << 20)
  for (const query of ['SRC\\old516.ts', 'LIB/next516.ts', 'lib/next', 'src\\\\old516.ts']) {
    const request = { file: source, mode: 'files', query }
    const hit = await searchFile(request, { cache })
    assert.deepEqual(hit, await searchFile(request))
    if (query === 'lib/next') {
      assert.equal(hit.count, 517)
      assert.deepEqual(
        hit.lines,
        Array.from({ length: 20 }, (_, i) => 2 * i + 3)
      )
    } else assert.deepEqual(hit.lines, query.includes('\\\\') ? [] : [1035])
  }
  cache.clear()
})

test('standalone projections retain outcome semantics and public key order', () => {
  const fields = [
    'opaqueExecs',
    'partialExecs',
    'unlinkedContinuations',
    'unlinkedResults',
    'truncatedFields'
  ]
  assert.deepEqual(coverageKeys, fields)
  assert.deepEqual(Object.keys(emptyCoverage), fields)
  assert.deepEqual(Object.keys(sumCounts([])), [
    'input',
    'freshInput',
    'cachedInput',
    'cacheWriteInput',
    'output',
    'reasoningOutput',
    'total'
  ])
  const statuses = ['completed', 'failed', 'interrupted', 'unknown', 'running', 'pending']
  const processes = statuses.map((status) => ({ status }))
  const selected = (filter) =>
    processes.filter((process) => matchesCommandFilter({ process }, filter)).map((p) => p.status)
  assert.deepEqual(selected('failed'), ['failed', 'interrupted'])
  assert.deepEqual(selected('unknown'), ['unknown', 'running', 'pending'])
  assert.deepEqual(commandStats(processes), { count: 0, successful: 1, failed: 2 })
  const first = sumCounts([])
  first.input++
  assert.equal(sumCounts([]).input, 0)
})

test('command-only pages preserve raw spelling, subcall order and duplicate commands', async () => {
  const item = (payload) => JSON.stringify({ type: 'response_item', payload })
  const rows = [JSON.stringify({ type: 'session_meta', payload: { cwd: '/repo' } })]
  const cmds = ['  cargo test   ', 'git status', '\ufeff   ', 'echo ' + 'a'.repeat(32768)]
  for (let i = 0; i < 70; i++) {
    const call_id = String(i)
    rows.push(
      item({
        type: 'function_call',
        name: 'exec_command',
        call_id,
        arguments: JSON.stringify({ cmd: cmds[i % cmds.length] })
      })
    )
    rows.push(item({ type: 'function_call_output', call_id, output: 'Process exited with code 0' }))
  }
  rows.push(
    item({
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'nested',
      input: 'await tools.exec_command({cmd:"first"});await tools.exec_command({cmd:"second"})'
    })
  )
  const data = rows.join('\n\n')
  const input = new File([data], 'commands.jsonl')
  const { result } = await analyzeDetail(input, { shell: false })
  const list = result.processes
    .sort((a, b) => a.sequence - b.sequence)
    .map((p) => p.command)
    .filter((s) => s.trim())
  assert.deepEqual(list.slice(-2), ['first', 'second'])
  assert.ok(list.length > 50)
  assert.ok(list.join('').length > 65536)
  const refs = commandSources(result.activity.tools)
  for (const source of [input, file(data), new File([gzipSync(data)], 'commands.jsonl.gz')]) {
    assert.deepEqual(await exportCommands(source, refs), list)
  }
})

test('trace inspection shares attachment and Unicode budgets across ordered source rows', async () => {
  const n = 256 * 1024
  const msg = (text, prefix) => ({
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text },
      ...Array.from({ length: 63 }, (_, i) => ({ type: 'input_file', filename: prefix + i }))
    ]
  })
  const result = (output) => ({ type: 'function_call_output', output })
  const rows = [
    msg('first', 'a'),
    msg('second', 'b'),
    result('x'.repeat(n - 3)),
    result('🧪next'),
    result('discard')
  ]
  let size = 0
  const parts = rows.map((payload) => JSON.stringify({ type: 'response_item', payload }) + '\n')
  const refs = parts.map((s, i) => {
    const byteStart = size
    size += Buffer.byteLength(s)
    return { line: 2 * i + 3, byteStart, byteEnd: size - 1 }
  })
  const source = new File(parts, 'rows.jsonl')
  const view = await inspectTrace(source, { kind: 'tool', refs })
  assert.equal(view.message, 'first')
  assert.equal(view.output, 'x'.repeat(n - 3) + '\n\n\n… 内容过长，已截断')
  assert.ok(view.raw.startsWith('L3\n') && view.raw.includes('\n\nL5\n'))
  assert.equal(view.attachments.length, 100)
  assert.equal(view.attachments[63], 'b0')
  assert.equal(view.attachments.at(-1), 'b36')
  const empty = await inspectTrace(source, { kind: 'tool', refs: [] })
  assert.deepEqual(empty, { message: '', input: '', output: '', raw: '', attachments: [] })
})
