import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { createTimeline } from '../dist/index.js'
import {
  analyzeDetail,
  parseDetail,
  inspectTrace,
  searchTrace,
  createTraceIndex,
  estimateApiCost,
  createPatchAnalyzer,
  analyzeShellProcesses,
  tokenizeCommand,
  verifyCompaction,
  processRecord,
  scanSessionCompression,
  prepare,
  defaults,
  conversation,
  breakdown,
  presetPlan,
  decodeExecSource
} from '@winrisef/codex-session/audit'

const line = (type, payload) => ({ type, payload })
const item = (type, p) => line('response_item', { type, ...p })
const event = (type, p) => line('event_msg', { type, ...p })
const msg = (t) => item('message', { role: 'user', content: [{ type: 'input_text', text: t }] })
const context = line('turn_context', { model: 'demo', turn_id: 't', cwd: '/repo' })
const step = line('token_usage_record', {
  turn_id: 't',
  model: 'demo',
  usage: {
    total_tokens: 110,
    input_tokens: 100,
    output_tokens: 10,
    cached_input_tokens: 20,
    cache_write_input_tokens: 5
  }
})
const call = (name, call_id, args) =>
  item('function_call', { name, call_id, arguments: JSON.stringify(args) })
const result = (call_id, output) => item('function_call_output', { call_id, output })
const bytes = (...rows) =>
  Buffer.from(
    '\ufeff' +
      rows
        .map((r, i) =>
          JSON.stringify({ ...r, timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() })
        )
        .join('\r\n')
  )
const text = '中文 🌲 query'
const raw = bytes(
  context,
  event('user_message', { message: text }),
  msg(text),
  item('custom_tool_call', {
    call_id: 'x',
    name: 'exec',
    input: "const read=path=>tools.read_file({path});await Promise.all(['a.ts','b.ts'].map(read))"
  }),
  item('custom_tool_call_output', { call_id: 'x', output: 'shared marker' }),
  call('exec_command', 'p', { cmd: 'git status' }),
  result('p', { session_id: 12 }),
  call('write_stdin', 'w', { session_id: 12 }),
  result('w', { exit_code: 0, output: 'final-marker' }),
  event('agent_message', { message: 'complete' }),
  step,
  event('task_complete', { turn_id: 't', duration_ms: 8000 })
)
const file = new File([raw], 'fixture.jsonl', { lastModified: 1 })
const prices = {
  unitTokens: 100,
  models: {
    base: {
      aliases: ['demo'],
      rates: { input: 1, cachedInput: 1, cacheWriteInput: 1, output: 1 },
      longContext: { minInputTokens: 100, rates: { input: 2, cachedInput: 1, cacheWriteInput: 4, output: 3 } }
    }
  }
}

test('detail graph preserves mirrors, process continuations, tool evidence and step attribution', async () => {
  const { result: r } = await parseDetail(file, { shell: false })
  assert.equal(r.trajectory.filter((e) => e.kind === 'user').length, 1)
  assert.deepEqual(
    r.trajectory.find((e) => e.kind === 'user').refs.map((r) => r.line),
    [3, 2]
  )
  assert.equal(r.trajectory.filter((e) => e.step).length, 1)
  const child = r.trajectory.find((e) => e.kind === 'subtool')
  assert.equal(child.parentId, r.trajectory.find((e) => e.tool?.name === 'exec').id)
  assert.equal(JSON.parse((await inspectTrace(file, child)).input).path, 'a.ts')
  assert.deepEqual(await searchTrace(file, 'FINAL-marker'), [9])
  assert.deepEqual(await searchTrace(file, 'git status'), [6])
  assert.equal(r.processes[0].status, 'completed')
  assert.deepEqual(r.processes[0].continuationCallIds, ['w'])
  assert.deepEqual(
    r.fileAudit.reads.map((f) => f.path),
    ['/repo/a.ts', '/repo/b.ts']
  )
  assert.equal(r.fileAudit.reads[0].occurrences[0].status, 'unknown')
  assert.equal(r.performance.turns[0].durationMs, 8000)
  const db = await createTimeline()
  const a = await db.analyze(raw)
  assert.equal(r.activity.requests[0].toolCallCount, a.requests[0].toolCallCount)
  assert.equal(r.activity.requests[0].toolDurationMs, a.requests[0].toolDurationMs)
  assert.equal(r.tokenUsage.total.total, a.summary.tokenUsage.total.total)
  db.dispose()
  const price = estimateApiCost(r.tokenUsage, prices)
  assert.ok(Math.abs(price.total - 2.2) < 1e-12)
  assert.equal(estimateApiCost({ ...r.tokenUsage, complete: false }, prices), undefined)
  assert.equal(estimateApiCost({ ...r.tokenUsage, scope: 'possibly-inherited' }, prices), undefined)
})

test('bounded streaming detail matches indexed detail for byte splits, CRLF, BOM and compressed inputs', async () => {
  const expected = await parseDetail(file, { shell: false })
  let reads = 0
  async function* feed() {
    reads++
    for (const byte of raw) yield Uint8Array.of(byte)
  }
  for (const input of [
    feed(),
    { input: gzipSync(raw), compression: 'gzip' },
    { input: zstdCompressSync(raw), compression: 'zstd' }
  ]) {
    const got = await analyzeDetail(input, { shell: false })
    const { source, ...details } = got.result
    const { source: _, ...original } = expected.result
    assert.deepEqual(details, original)
    assert.equal(source.lineCount, 12)
  }
  assert.equal(reads, 1)
  const data = bytes(line('compacted', { replacement_history: ['x'.repeat(1024 ** 2)] }), msg('test'))
  const a = await analyzeDetail(data, { maxRecordBytes: 512, shell: false })
  assert.deepEqual(
    a.result.trajectory.map((e) => e.kind),
    ['compact', 'user']
  )
  await assert.rejects(analyzeDetail(data, { maxRecordBytes: 4 }), { code: 'RESOURCE_LIMIT' })
  await assert.rejects(analyzeDetail(data, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  const packed = new File([zstdCompressSync(raw)], 'source.jsonl.zst')
  const { snapshot, result: r } = await parseDetail(packed)
  assert.equal(r.source.size, packed.size)
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), raw)
})

test('Tree-sitter identifies three dialects, nested commands, loops and quoted argv without invoking them', async () => {
  const jobs = ['powershell', 'bash', 'cmd'].map((shellHint, id) => ({
    id: String(id),
    shellHint,
    command: 'git status'
  }))
  jobs[0].command =
    'foreach($file in $files){ git diff -- "$file" }; docker compose exec app sh -lc "git status"'
  await analyzeShellProcesses(jobs)
  assert.deepEqual(
    jobs[0].analysis.commands.map((c) => c.normalizedName),
    ['git', 'docker', 'git']
  )
  assert.equal(jobs[0].analysis.commands[0].inLoop, true)
  assert.equal(jobs[0].analysis.commands[2].depth, 1)
  for (const p of jobs) assert.equal(p.analysis.commands[0].category, 'git')
  const { result: r } = await parseDetail(
    new File(
      [
        bytes(
          context,
          call('exec_command', 'a', { cmd: 'cat src/{a,b}.ts', shell: 'bash' }),
          result('a', { exit_code: 0 })
        )
      ],
      'read.jsonl'
    )
  )
  assert.deepEqual(
    r.fileAudit.reads.map((f) => f.path),
    ['/repo/src/a.ts', '/repo/src/b.ts']
  )
  assert.equal(r.fileAudit.readOperations, 1)
})

test('Rust patch normalization, successful moves and failed edits', async () => {
  const analyze = await createPatchAnalyzer()
  assert.equal(analyze({ path: 'f', operation: 'delete', diff: '-a\n-b' }).deletions, 2)
  assert.equal(analyze({ path: 'f', operation: 'modify', diff: '-old\n+new' }).mode, 'fragment')
  const rows = [false, true].map((success) =>
    event('patch_apply_end', {
      success,
      changes: { 'a.ts': { type: 'update', move_path: 'b.ts', unified_diff: '@@ -1 +1 @@\n-before\n+after' } }
    })
  )
  const { result: r } = await analyzeDetail(bytes(context, ...rows))
  assert.equal(r.fileAudit.patchAttempts, 2)
  assert.equal(r.fileAudit.failedPatchAttempts, 1)
  assert.deepEqual(
    r.fileAudit.changes.map((f) => [f.path, f.additions, f.deletions]),
    [['/repo/b.ts', 1, 1]]
  )
  assert.equal(r.fileAudit.changes[0].patches[0].operation, 'move')
})

test('audit compaction preserves content, accounts for original media, and detects intentional edits', async () => {
  const media = 'data:image/png;base64,YWJj'
  const src = new File(
    [
      bytes(
        context,
        msg(text),
        event('user_message', { message: text }),
        line('compacted', { replacement_history: [{ image_url: media }] }),
        step
      )
    ],
    'session.jsonl'
  )
  const scan = await scanSessionCompression(src)
  const split = breakdown(scan.rows, src.size)
  assert.equal(
    Object.values(split.bytes).reduce((a, b) => a + b, 0),
    src.size
  )
  assert.equal(split.count, 1)
  const audit = await verifyCompaction(src, { catalog: prices })
  assert.equal(audit.equal, true)
  assert.equal(audit.report.rewrittenRecords, 1)
  assert.ok((await audit.blob.text()).includes(media))
  const deep = await verifyCompaction(src, { edits: 'deep' })
  assert.ok(!(await deep.blob.text()).includes(media))
  assert.equal(
    (await (await conversation(src, (await parseDetail(src)).result.trajectory)).text()).split(text).length,
    2
  )
  const plan = presetPlan(scan.rows, 'custom')
  plan.set(999, ['record'])
  await assert.rejects(prepare(src, scan, { plan, options: defaults, keep: new Map() }), RangeError)
  assert.equal(decodeExecSource('globalThis.shouldNotRun=true; tools[name]()', 'x').calls.length, 0)
  assert.equal(globalThis.shouldNotRun, undefined)
})

test('physical bytes survive compressed async iterables and both detail paths honor the decoded limit', async () => {
  const packed = gzipSync(raw)
  async function* chunks() {
    yield packed.subarray(0, 4)
    yield packed.subarray(4)
  }
  const input = { compression: 'gzip', input: chunks() }
  const res = await analyzeDetail(input, { shell: false })
  assert.equal(res.result.source.size, packed.length)
  await assert.rejects(analyzeDetail({ ...input, input: chunks() }, { maxDecodedBytes: raw.length - 1 }), {
    code: 'RESOURCE_LIMIT'
  })
  await assert.rejects(parseDetail(file, { maxDecodedBytes: raw.length - 1 }), { code: 'RESOURCE_LIMIT' })
  const blocked = new AbortController()
  const reader = new ReadableStream()
  const parsing = analyzeDetail(reader, { signal: blocked.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  blocked.abort()
  await assert.rejects(parsing, { code: 'ABORTED' })
  assert.equal(reader.locked, false)
})

test('detail snapshots detach from a changing file in one pass and reject short reads', async () => {
  let opened = 0
  class ChangingFile extends File {
    stream() {
      if (++opened > 1) throw Error('file changed')
      return super.stream()
    }
    slice() {
      throw Error('file changed')
    }
  }
  const src = new ChangingFile([raw], 'live.jsonl', { type: 'application/x-ndjson', lastModified: 123 })
  const { snapshot } = await parseDetail(src, { shell: false })
  assert.notEqual(snapshot, src)
  assert.equal(snapshot.type, src.type)
  assert.equal(snapshot.lastModified, src.lastModified)
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), raw)
  assert.deepEqual(await searchTrace(snapshot, 'final-marker'), [9])
  assert.equal(opened, 1)
  const short = new File([raw, 'missing'], 'changed.jsonl')
  short.stream = () => file.stream()
  await assert.rejects(parseDetail(short), { code: 'INPUT_READ' })
  await assert.rejects(searchTrace(short, 'marker'), { code: 'INPUT_READ' })
  await assert.rejects(scanSessionCompression(short), { code: 'INPUT_READ' })
})

test('detail joins physical headers with timeline events around blanks and invalid rows', async () => {
  const prefix = Buffer.from('\ufeffx\r\n\n{"type":"world_state"}\r\n')
  const body = Buffer.from(JSON.stringify(msg(text)))
  const input = Buffer.concat([prefix, body, Buffer.from('\r\n!')])
  const { snapshot, result: r } = await parseDetail(new File([input], 'mixed.jsonl'), { shell: false })
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), input)
  assert.equal(r.source.lineCount, 5)
  assert.equal(r.source.recordCount, 4)
  assert.deepEqual(r.trajectory.find((e) => e.kind === 'user').refs, [
    { line: 4, byteStart: prefix.length, byteEnd: prefix.length + body.length }
  ])
  assert.deepEqual(
    r.diagnostics.filter((d) => d.code === 'JSONL_LINE_INVALID').map((d) => d.sourceRef),
    [
      { line: 1, byteStart: 3, byteEnd: 4 },
      { line: 5, byteStart: input.length - 1, byteEnd: input.length }
    ]
  )
})

test('archive pairing and duplicate rules survive batch boundaries without crossing turns', async () => {
  const repeated = event('token_count', { rate_limits: { v: '一' }, info: {} })
  const rows = [
    context,
    ...Array.from({ length: 254 }, () => line('unknown', {})),
    event('user_message', { message: text }),
    msg(text),
    repeated,
    repeated,
    event('task_complete', {}),
    line('turn_context', { turn_id: 'next' }),
    msg(text),
    repeated
  ]
  const file = new File([bytes(...rows)], 'batch.jsonl')
  const scan = await scanSessionCompression(file)
  assert.equal(scan.rows[255].mirrorOf, 257)
  assert.ok(scan.rows[255].actions.includes('event-messages'))
  assert.equal(scan.rows[258].actions.includes('duplicate-records'), true)
  assert.equal(scan.rows.at(-1).actions.includes('duplicate-records'), false)
  assert.equal(scan.rows.at(-1).actions.includes('rate-limits'), true)
  assert.equal(scan.turnCount, 2)
  const sorted = scan.rows.toSorted((a, b) => b.byteSize - a.byteSize)
  assert.deepEqual(breakdown(scan.rows, file.size).largest, sorted.slice(0, 8))
  for (const rule of scan.rules)
    assert.equal(rule.affectedRecords, scan.rows.filter((r) => r.actions.includes(rule.id)).length)
})

test('independent audit tasks preserve category namespaces, orphan order and precise durations', async () => {
  const elapsed = 0.30000000000000004
  const data = bytes(
    context,
    result('orphan-b', 'unlinked'),
    result('orphan-a', 'unlinked'),
    result('web', { exit_code: 0, wall_time_seconds: elapsed }),
    call('web__run', 'web', {}),
    call('mcp__files__read_file', 'file', { path: 'sub/../README' }),
    result('file', { exit_code: 0 }),
    step
  )
  const [a, b] = await Promise.all([
    analyzeDetail(data, { shell: false }),
    analyzeDetail(raw, { shell: false })
  ])
  assert.equal(a.result.activity.tools[0].durationMs, elapsed * 1000)
  assert.deepEqual(
    a.result.activity.tools.map((t) => t.category),
    ['web', 'mcp']
  )
  assert.deepEqual(
    a.result.diagnostics.filter((d) => d.code === 'TOOL_CALL_MISSING').map((d) => d.sourceRef.line),
    [2, 3]
  )
  assert.equal(a.result.fileAudit.reads[0].path, '/repo/README')
  assert.equal(b.result.fileAudit.reads.length, 2)
})

test('large audit commands span pages and do not mutate a resident timeline', async () => {
  const db = await createTimeline()
  try {
    await db.import([{ sourceId: 'keep', input: raw }])
    const expected = db.query()
    // Cross the 2,048-row binary trajectory page and associate a late step.
    const loops = 2050
    const data = bytes(
      context,
      ...Array.from({ length: loops }, (_, i) => [
        call('read_file', 'file-' + i, { path: './shared.ts' }),
        result('file-' + i, { exit_code: i % 2 })
      ]).flat(),
      step
    )
    const { result: r } = await analyzeDetail(data, { shell: false })
    assert.equal(r.activity.tools.length, loops)
    assert.equal(r.trajectory.at(-1).tool.callId, 'file-' + (loops - 1))
    assert.equal(r.trajectory[1].step, r.activity.requests[0])
    assert.equal(r.activity.requests[0].toolCallIds.length, loops)
    assert.equal(r.fileAudit.reads[0].count, loops)
    assert.equal(r.fileAudit.reads[0].occurrences.at(-1).status, 'failed')
    assert.equal(
      r.trajectory.findIndex((e) => e.kind === 'model'),
      1
    )
    assert.deepEqual(db.query(), expected)
  } finally {
    db.dispose()
  }
})

test('streaming detail consumes borrowed pages before producers overwrite them', async () => {
  const body = bytes(context, msg('🧪'.repeat(30000)), step)
  async function* producer() {
    const page = new Uint8Array(353)
    for (let offset = 0; offset < body.length; offset += page.length) {
      const src = body.subarray(offset, offset + page.length)
      page.set(src)
      yield page.subarray(0, src.length)
      page.fill(0)
    }
  }
  const { result: r } = await analyzeDetail(producer())
  assert.equal(r.source.size, body.length)
  assert.equal(r.tokenUsage.total.total, 110)
  assert.equal(r.trajectory[1].preview, '🧪'.repeat(180))
  const packed = {
    compression: 'zstd',
    input: zstdCompressSync(body),
    zstdWasm: await (await import('node:fs/promises')).readFile(new URL('../dist/zstd.wasm', import.meta.url))
  }
  assert.deepEqual((await analyzeDetail(packed)).result.trajectory, r.trajectory)
})

test('resident search spans WASM pages, excludes history and never reopens its source', async () => {
  const needle = 'Ab🌊中文'
  const file = new File(
    [
      bytes(
        msg('x'.repeat(65535) + needle),
        msg(needle),
        line('compacted', { replacement_history: [needle] }),
        item('reasoning', { content: needle }),
        result('f', needle),
        msg('')
      )
    ],
    'find.jsonl'
  )
  const expected = [1, 2, 5]
  assert.deepEqual(await searchTrace(file, needle.toLowerCase()), expected)
  const index = await createTraceIndex(file)
  file.stream = file.slice = () => {
    throw Error('source reopened')
  }
  assert.deepEqual(index.search(needle.toUpperCase()), { total: 3, lines: expected })
  assert.deepEqual(index.search(needle, { offset: 1, limit: 1 }), { total: 3, lines: [2] })
  assert.deepEqual(index.search(''), { total: 4, lines: [1, 2, 5, 6] })
  assert.deepEqual(index.search('中文ab'), { total: 0, lines: [] })
  assert.throws(() => index.search(needle, { offset: -1 }), { code: 'RESOURCE_LIMIT' })
  index.dispose()
  assert.throws(() => index.search(needle), { code: 'DISPOSED' })
  await assert.rejects(createTraceIndex(new File([raw], 'limit.jsonl'), { maxBytes: 3 }), {
    code: 'RESOURCE_LIMIT'
  })
  await assert.rejects(createTraceIndex(new File([raw], 'abort.jsonl'), { signal: AbortSignal.abort() }), {
    code: 'ABORTED'
  })
})

test('interleaved edits merge Windows aliases without renumbering patches', async () => {
  const edit = (path, move_path) =>
    event('patch_apply_end', {
      success: true,
      changes: { [path]: { type: 'update', move_path, unified_diff: '@@ -1 +1 @@\n-old\n+new' } }
    })
  const {
    result: { fileAudit }
  } = await analyzeDetail(
    bytes(
      line('turn_context', { cwd: 'C:\\repo' }),
      edit('src/a.ts', 'src/B.ts'),
      edit('x.ts'),
      edit('C:\\REPO\\src\\b.ts')
    )
  )
  assert.equal(fileAudit.changes.length, 2)
  const merged = fileAudit.changes.find((f) => f.key === 'c:/repo/src/b.ts')
  assert.deepEqual(merged.operations, ['move', 'modify'])
  assert.deepEqual([merged.additions, merged.deletions], [2, 2])
  assert.deepEqual(
    merged.patches.map((p) => p.id),
    ['patch-2-0', 'patch-4-2']
  )
})

test('rule counters, preset priority and media multiplicity survive page boundaries', async () => {
  const uri = 'data:image/png;base64,YWJj'
  const image = { type: 'input_image', image_url: uri }
  const rows = Array.from({ length: 4096 }, () => item('reasoning', {}))
  const file = new File(
    [bytes(...rows, line('compacted', { replacement_history: [image, image] }))],
    'bulk.jsonl'
  )
  const scan = await scanSessionCompression(file)
  assert.equal(scan.rules.length, 15)
  assert.deepEqual(
    scan.rules.find((r) => r.id === 'inline-media'),
    { id: 'inline-media', occurrences: 2, affectedRecords: 1, candidateBytes: uri.length * 2 }
  )
  assert.equal(scan.rules.find((r) => r.id === 'reasoning').affectedRecords, 4096)
  assert.equal(presetPlan(scan.rows, 'audit').size, 0)
  const plan = presetPlan(scan.rows, 'deep')
  assert.deepEqual(plan.get(4096), ['reasoning'])
  assert.deepEqual(plan.get(4097), ['compaction-history', 'inline-media'])
})

test('request boundaries are per turn and previous samples reset only their own segment', async () => {
  const usage = (id) =>
    line('token_usage_record', {
      ...step.payload,
      turn_id: id,
      usage: { ...step.payload.usage, reasoning_output_tokens: 4 }
    })
  const { result: r } = await analyzeDetail(
    bytes(
      context,
      item('reasoning', {}),
      event('task_started', { turn_id: 'b', started_at: '2025-12-31T23:59:59.000Z' }),
      item('message', { role: 'assistant', content: 'hello' }),
      usage('b'),
      context,
      usage('t'),
      usage('t')
    )
  )
  assert.deepEqual(
    r.activity.requests.map((q) => [
      q.startedAt,
      q.reasoningItemCount,
      q.assistantMessageCount,
      q.visibleOutputTokens,
      q.reasoningShareOfOutput
    ]),
    [
      ['2025-12-31T23:59:59.000Z', 0, 1, 6, 0.4],
      ['2026-01-01T00:00:00.000Z', 1, 0, 6, 0.4],
      ['2026-01-01T00:00:06.000Z', 0, 0, 6, 0.4]
    ]
  )
})

test('cross-page shell tokens preserve simple, quoted and dynamic source forms', () => {
  const path = '目录🌳'.repeat(17000)
  const tokens = tokenizeCommand('cat ' + path + ' "file name" $HOME', 'bash')
  assert.equal(tokens.length, 4)
  assert.deepEqual(tokens[1], { raw: path, value: path, dynamic: false, quoted: false })
  assert.deepEqual(tokens[2], { raw: '"file name"', value: 'file name', dynamic: false, quoted: true })
  assert.equal(tokens[3].dynamic, true)
})

test('large image projections keep visible text, fallback JSON, offsets and raw attachments', async () => {
  const media = 'data:image/png;base64,' + 'Z'.repeat(140000)
  const image = { type: 'input_image', image_url: media }
  const input = bytes(
    item('message', { role: 'user', content: [image, { type: 'input_text', text: 'visible 🧪' }] }),
    result('img', [image, { type: 'text', text: 'plain-text' }]),
    result('json', [{ type: 'log', image_url: media }]),
    item('message', { role: 'assistant', content: JSON.stringify(image) }),
    step
  )
  const source = new File([input], 'media.jsonl')
  const { snapshot, result: r } = await parseDetail(source, { shell: false })
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), input)
  const user = r.trajectory.find((e) => e.kind === 'user')
  assert.match(user.preview, /visible/)
  assert.equal(
    JSON.parse(await source.slice(user.refs[0].byteStart, user.refs[0].byteEnd).text()).payload.content[0]
      .image_url,
    media
  )
  const index = await createTraceIndex(source)
  assert.deepEqual(index.search('z'.repeat(100)).lines, [3, 4])
  assert.deepEqual(index.search('plain-text').lines, [2])
  assert.deepEqual(index.search('visible').lines, [1])
  index.dispose()
  assert.deepEqual(await searchTrace(source, 'z'.repeat(100)), [3, 4])
})

test('streamed search and compaction handle blank lines across pages without slicing', async () => {
  const text = 'x'.repeat(65536 * 2) + '🌲'
  const file = new File(
    ['\ufeff\n\r\n', JSON.stringify(msg(text)), '\r\n\n!\n', JSON.stringify(msg('last'))],
    'rows.jsonl'
  )
  file.slice = () => {
    throw Error('second read')
  }
  assert.deepEqual(await searchTrace(file, '🌲'), [3])
  const scan = await scanSessionCompression(file)
  assert.equal(scan.invalidRecords, 1)
  assert.deepEqual(
    scan.rows.map((r) => r.line),
    [3, 5, 6]
  )
  assert.equal(scan.rows.at(-1).end, file.size)
})

test('history byte accounting handles escapes, Unicode, mixed text and raw image payloads', async () => {
  const media = 'data:image/png;base64,' + '////'.repeat(18000)
  const history = [
    { image_url: media, note: '雪🌳"\\', nested: [{ b64_json: 'YWJj' }, '附图 ' + media + ' tail'] },
    { image_url: media }
  ]
  const source = JSON.stringify(line('compacted', { replacement_history: history })).replaceAll('/', '\\/')
  const file = new File([source], 'snap.jsonl')
  const scan = await scanSessionCompression(file)
  assert.equal(
    scan.rules.find((r) => r.id === 'compaction-history').candidateBytes,
    Buffer.byteLength(JSON.stringify(history))
  )
  assert.equal(scan.rows[0].mediaBytes, media.length * 3 + 4)
  assert.equal(scan.rows[0].media.length, 4)
  assert.equal(await file.text(), source)
})

test('timeline field limits preserve valid detail bodies and still reject malformed tails', async () => {
  const payload = { cwd: 'x'.repeat(70000), ...msg(text).payload }
  const row = item('message', payload)
  const input = Buffer.concat([
    bytes(context, row),
    Buffer.from('\n' + JSON.stringify(row) + '!\n' + JSON.stringify(msg('next')))
  ])
  const { result: r } = await analyzeDetail(input, { shell: false })
  assert.deepEqual(
    r.trajectory.filter((e) => e.kind === 'user').map((e) => e.refs[0].line),
    [2, 4]
  )
  assert.deepEqual(
    r.diagnostics.filter((d) => d.code === 'JSONL_LINE_INVALID').map((d) => d.sourceRef.line),
    [3]
  )
  await assert.rejects(analyzeDetail(input, { shell: false, maxRecordBytes: 1024 }), {
    code: 'RESOURCE_LIMIT'
  })
})

test('compaction image accounting matches the full transform and never rewrites retained images', async () => {
  const a = 'data:image/png;base64,' + 'A'.repeat(90000)
  const b = 'data:image/webp;base64,' + 'B'.repeat(17000)
  const image = { image_url: a }
  const second = { image_url: b }
  const cases = [
    [image, { nested: [second, { image_url: a + ' tail 🌳' }] }],
    ['\0' + '0', image, second],
    [image, '\0' + '0', second],
    [image, second, { image_url: '\0' + '0' }],
    [{ image_url: a + '\\' }, second, { image_url: a + '!' }],
    [image, { image_url: 'data:image/png;charset=binary;base64,' + 'C'.repeat(5000) }]
  ]
  for (const history of cases) {
    const record = line('compacted', { replacement_history: history, message: text })
    const file = new File([JSON.stringify(record)], 'history.jsonl')
    const scan = await scanSessionCompression(file)
    const expected = processRecord(record)
    assert.deepEqual(scan.rows[0].media, expected.media)
    assert.equal(scan.rows[0].mediaBytes, expected.mediaBytes)
    assert.equal(
      scan.rules.find((r) => r.id === 'compaction-history').candidateBytes,
      Buffer.byteLength(JSON.stringify(history))
    )
    const edits = { plan: new Map([[1, ['inline-media']]]), keep: new Map([[1, [0]]]), options: defaults }
    const output = await prepare(file, scan, edits)
    const body = JSON.parse((await output.blob.text()).split('\n').at(-1))
    assert.deepEqual(
      body.payload,
      JSON.parse(JSON.stringify(processRecord(record, { rules: ['inline-media'], keep: [0] }).next))
    )
  }
  const repeated =
    '{"type":"compacted","payload":{"replacement_history":[{"image_url":"' +
    a +
    '","image_url":"' +
    b +
    '"}]}}'
  const scan = await scanSessionCompression(new File([repeated], 'duplicate.jsonl'))
  assert.deepEqual(scan.rows[0].media, [{ type: 'image/webp', bytes: b.length, history: true }])
})

test('preset reuse preserves source order, drop priority and editable results', () => {
  const rows = Array.from({ length: 4100 }, (_, i) => ({
    sequence: i + 1,
    actions: ['rate-limits', 'reasoning', 'duplicate-records']
  }))
  rows[1].actions.reverse()
  const deep = presetPlan(rows, 'deep')
  assert.deepEqual(deep.get(1), ['reasoning'])
  assert.deepEqual(deep.get(2), ['duplicate-records'])
  deep.get(1).pop()
  assert.deepEqual(deep.get(4100), ['reasoning'])
  assert.deepEqual(presetPlan(rows, 'audit').get(1), ['duplicate-records'])
  rows[2].actions = [rows[0].actions.join(',')]
  assert.throws(() => presetPlan(rows, 'deep'), { code: 'RESOURCE_LIMIT' })
})

test('history removal skips just the validated array on the original file', async () => {
  const media = 'data:image/png;base64,' + 'A'.repeat(70000)
  const outside = 'data:image/png;base64,' + 'B'.repeat(71000)
  const payload = {
    message: '中文🌳',
    replacement_history: [[{ image_url: media, text: ']' }]],
    image_url: outside
  }
  const input = bytes(line('compacted', payload))
  const file = new File([input], 'history.jsonl')
  const scan = await scanSessionCompression(file)
  const edits = { plan: new Map([[1, ['compaction-history']]]), keep: new Map(), options: defaults }
  const full = await prepare(file, structuredClone(scan), edits)
  let omitted = false
  file.slice = (start, end) => {
    const first = input.indexOf(media)
    if (start < first && end > first) throw Error('discarded history was read')
    if (end === input.indexOf('[[') + 1) omitted = true
    return Blob.prototype.slice.call(file, start, end)
  }
  const fast = await prepare(file, scan, edits)
  assert.equal(omitted, true)
  assert.deepEqual(await fast.blob.arrayBuffer(), await full.blob.arrayBuffer())
  const body = JSON.parse((await fast.blob.text()).split('\n').at(-1))
  assert.deepEqual(body.payload, { message: payload.message, image_url: outside })
  const other = new File([input], 'different.jsonl')
  let reread = false
  other.slice = (start, end) => {
    reread ||= end - start === scan.rows[0].byteSize
    return Blob.prototype.slice.call(other, start, end)
  }
  await prepare(other, scan, edits)
  assert.equal(reread, true)
  edits.plan.set(1, ['compaction-history', 'inline-media'])
  edits.keep.set(1, [1])
  delete file.slice
  const kept = await prepare(file, scan, edits)
  const fallback = await prepare(other, scan, edits)
  assert.deepEqual(await kept.blob.arrayBuffer(), await fallback.blob.arrayBuffer())
  assert.deepEqual(JSON.parse((await kept.blob.text()).split('\n').at(-1)), body)
})

test('metadata-only and selective edits keep exact ASCII images, previews and escaped values', async () => {
  const a = 'data:image/png;base64,' + 'A'.repeat(70001)
  const b = 'data:image/jpeg;base64,' + '/'.repeat(70003)
  const meta = { internal_chat_message_metadata_passthrough: { id: 'test' } }
  for (const note of ['雪🌳', '\u00000', '\\u00000']) {
    const blocks = [{ image_url: a }, { image_url: b }, { text: note }]
    const row = item('function_call_output', { call_id: 'id', output: blocks, ...meta })
    const input = new File([JSON.stringify(row)], 'media.jsonl')
    const scan = await scanSessionCompression(input)
    assert.match(scan.rows[0].detail, /内嵌媒体 image\/png/)
    assert.equal(scan.rows[0].mediaBytes, a.length + b.length)
    const edits = { plan: presetPlan(scan.rows, 'audit'), options: defaults, keep: new Map() }
    const cache = new Map()
    const output = await prepare(input, scan, edits, cache)
    const expected = item('function_call_output', { call_id: 'id', output: blocks })
    assert.equal((await output.blob.text()).split('\n').at(-1), JSON.stringify(expected))
    edits.plan.set(1, ['internal-metadata', 'inline-media'])
    edits.keep.set(1, [1])
    const selective = await prepare(input, scan, edits, cache)
    const changed = JSON.parse((await selective.blob.text()).split('\n').at(-1))
    assert.match(changed.payload.output[0].image_url, /已裁剪/)
    assert.equal(changed.payload.output[1].image_url, b)
    assert.equal(changed.payload.output[2].text, note)
  }
})

test('developer images stay protected from duplicate removal even when repeated', async () => {
  const make = (c) =>
    item('message', {
      role: 'developer',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + c.repeat(80000) }]
    })
  const input = new File([bytes(make('A'), make('B'), make('B'))], 'developer.jsonl')
  const scan = await scanSessionCompression(input)
  assert.equal(scan.rules.find((r) => r.id === 'duplicate-records').affectedRecords, 0)
  assert.deepEqual(
    scan.rows.map((r) => r.media.length),
    [1, 1, 1]
  )
})

test('resident trigram pruning preserves exact hits and pages with a tight budget', async () => {
  const source = new File(
    [
      bytes(
        ...Array.from({ length: 900 }, (_, i) =>
          msg('a'.repeat(1100) + (i % 17 === 0 ? '🌳中 LATE' : 'early'))
        )
      )
    ],
    'resident.jsonl'
  )
  const expected = await createTraceIndex(source, { strategy: 'linear' })
  for (const maxBytes of [1100000, 2 ** 21]) {
    const index = await createTraceIndex(source, { maxBytes, strategy: 'trigram' })
    for (const q of ['', 'a', 'aa', 'aaa', 'EARLY', '🌳中', '中 late', 'never', 'lateaaa']) {
      const page = { offset: 15, limit: 19 }
      assert.deepEqual(index.search(q, page), expected.search(q, page))
    }
    index.dispose()
  }
  expected.dispose()
})

test('discarded shared previews stay inspectable and process outputs keep their original ownership', async () => {
  const exec = (call_id, input) => item('custom_tool_call', { name: 'exec', call_id, input })
  const out = (call_id, output) => item('custom_tool_call_output', { call_id, output })
  const command = "await tools.exec_command({cmd:'echo one'})"
  const read = "await tools.read_file({path:'a'})"
  assert.deepEqual(processRecord(item('message', { text: 'hello' })).next, { type: 'message', text: 'hello' })
  const marker = 'visible only by range ' + 'x'.repeat(20000)
  const f = new File(
    [
      bytes(
        context,
        exec('many', command + ';' + read),
        out('many', marker),
        exec('one', command),
        out('one', 'kept'),
        out('early', 'before'),
        exec('early', command),
        call('exec_command', 'dup', { cmd: 'echo original' }),
        exec('dup', read),
        out('dup', 'ambiguous'),
        exec('nested', command + ';' + read),
        out('nested:0', 'child only'),
        step
      )
    ],
    'ownership.jsonl'
  )
  const { result: r, snapshot } = await parseDetail(f, { shell: false })
  const outputs = new Map(r.processes.map((p) => [p.callId, p.output]))
  assert.equal(outputs.get('many:0'), undefined)
  assert.equal(outputs.get('one:0'), 'kept')
  assert.equal(outputs.get('early:0'), 'before')
  assert.equal(outputs.get('dup'), undefined)
  assert.ok(r.diagnostics.some((d) => d.code === 'TOOL_RESULT_AMBIGUOUS'))
  assert.equal(outputs.get('nested:0'), 'child only')
  const group = r.trajectory.find((e) => e.tool?.callId === 'many')
  assert.equal((await inspectTrace(snapshot, group)).output, marker)
})

test('image ranges validate across pages and reset after invalid lines', async () => {
  const prefix = 'data:image/png;base64,'
  const good = prefix + 'A'.repeat(210000)
  const history = [
    { image_url: good },
    ...[95, 96, 65535, 65536, 131074, good.length - 1].map((i) => ({
      image_url: good.slice(0, i) + '!' + good.slice(i + 1)
    })),
    { other: good },
    { image_url: good }
  ]
  const record = line('compacted', { replacement_history: history })
  const valid = JSON.stringify(record).replaceAll('"image_url":', '"image_url" \t: ')
  const input = Buffer.from('!\r\n' + valid + '\n' + valid.slice(0, -1) + '!\n' + valid)
  const file = new File([input], 'ranges.jsonl')
  file.stream = () =>
    new ReadableStream({
      start(c) {
        for (let i = 0; i < input.length; i += 32771) c.enqueue(input.subarray(i, i + 32771))
        c.close()
      }
    })
  const scan = await scanSessionCompression(file)
  const expected = processRecord(record)
  assert.equal(scan.invalidRecords, 2)
  for (const i of [1, 3]) assert.deepEqual(scan.rows[i].media, expected.media)
  assert.equal(
    scan.rules.find((r) => r.id === 'compaction-history').candidateBytes,
    2 * Buffer.byteLength(JSON.stringify(history))
  )
})

test('paged joins handle a result before its call across a marker-only page', async () => {
  const input = bytes(
    context,
    result('later', { exit_code: 0, output: 'from previous page' }),
    ...Array.from({ length: 2050 }, () => item('reasoning', {})),
    call('exec_command', 'later', { cmd: 'echo later' }),
    step
  )
  const { result: r } = await analyzeDetail(input, { shell: false })
  assert.equal(r.activity.requests[0].reasoningItemCount, 2050)
  assert.equal(r.processes[0].output, 'from previous page')
  assert.equal(r.processes[0].status, 'completed')
  assert.deepEqual(
    r.activity.tools[0].sourceRefs.map((x) => x.line),
    [2053, 2]
  )
})

test('repeated shell scripts have separate output, parent IDs and dialects', async () => {
  const command = "bash -c 'git status'"
  const jobs = ['p1', 'longer-id', 'third'].map((id, i) => ({
    id,
    command,
    shellHint: i === 2 ? 'powershell' : 'bash'
  }))
  await analyzeShellProcesses(jobs)
  assert.equal(jobs[2].analysis.dialect, 'powershell')
  const [a, b] = jobs.map((p) => p.analysis)
  assert.ok(b.commands.length >= 2)
  assert.equal(b.commands[1].parentId, b.commands[0].id)
  assert.ok(b.commands.every((c) => c.id.startsWith('longer-id:')))
  b.commands[0].name = 'changed'
  b.notes.push('changed')
  assert.equal(a.commands[0].name, 'bash')
  assert.deepEqual(a.notes, [])
})

test('recovered command trees count every missing and erroneous node', async () => {
  const job = { id: 'malformed', shellHint: 'cmd', command: 'git status > > &&' }
  await analyzeShellProcesses([job])
  assert.equal(job.analysis.status, 'partial')
  assert.equal(job.analysis.errorCount, 3)
})

test('timeline and audit use the same bounded tool timing evidence', async () => {
  const db = await createTimeline()
  try {
    for (const [output, ms, source] of [
      [{ metadata: { wall_time_seconds: 7 }, exit_code: 0 }, 1000, 'correlated'],
      [{ data: { data: { wall_time_seconds: 7 } } }, 1000, 'correlated'],
      [{ metadata: { wall_time_seconds: 7 }, data: { wallTimeSeconds: 0.125 } }, 125, 'recorded'],
      [{ wall_time_seconds: 0 }, 0, 'recorded'],
      [[{ text: 'Wall time 0.25 seconds' }], 250, 'recorded'],
      ['Wall time 7 seconds', 7000, 'recorded']
    ]) {
      const input = bytes(context, call('exec_command', 'c', { cmd: 'pwd' }), result('c', output), step)
      const analysis = await db.analyze(input)
      const { result: r } = await analyzeDetail(input, { shell: false })
      for (const e of [analysis.executions[0], r.activity.tools[0]]) {
        assert.equal(e.durationMs, ms)
        assert.equal(e.durationSource, source)
      }
      assert.equal(r.activity.requests[0].toolDurationMs, analysis.requests[0].toolDurationMs)
      if (ms === 7000) assert.equal(r.activity.requests[0].toolDurationMs, 2000)
    }
  } finally {
    db.dispose()
  }
})

test('prepare rejects stale scans before applying offsets, including same-size replacements', async () => {
  const make = (text) => new File([bytes(context, msg(text), step)], 'file.jsonl', { lastModified: 1 })
  const original = make('abc')
  const scan = await scanSessionCompression(original)
  const edits = { plan: new Map([[2, ['conversation-user']]]), keep: new Map(), options: defaults }
  const cache = new Map()
  const valid = await prepare(original, scan, edits, cache)
  const clone = structuredClone(scan)
  for (const changed of [make('xyz'), make('longer')]) {
    await assert.rejects(prepare(changed, clone, edits, cache), { code: 'SOURCE_MISMATCH' })
    await assert.rejects(prepare(changed, scan, edits), { code: 'SOURCE_MISMATCH' })
  }
  assert.deepEqual(
    await (await prepare(make('abc'), clone, edits)).blob.arrayBuffer(),
    await valid.blob.arrayBuffer()
  )
  clone.rows[1].ref.byteEnd = original.size + 1
  await assert.rejects(prepare(original, clone, edits), { code: 'SOURCE_MISMATCH' })
})

test('compaction changes only selected values and retains exact JSON numeric literals', async () => {
  const exact = '[9007199254740993,-9007199254740993,0.1234567890123456789,1.00e+99,-0]'
  const meta = { internal_chat_message_metadata_passthrough: { discard: true } }
  const record = item('message', {
    role: 'user',
    content: [{ type: 'input_text', text: 'visible' }],
    nested: { numbers: 'REPLACE' },
    ...meta
  })
  const source = new File(
    [bytes(context, record, step).toString().replace('"REPLACE"', exact)],
    'precision.jsonl'
  )
  const report = await verifyCompaction(source, { shell: false })
  assert.equal(report.equal, true)
  assert.equal(report.report.rewrittenRecords, 1)
  const output = await report.blob.text()
  assert.ok(output.includes(exact))
  assert.ok(!output.includes('internal_chat_message_metadata_passthrough'))
  const media = 'data:image/png;base64,' + 'A'.repeat(100000)
  const file = new File(
    [
      JSON.stringify(
        result('r', [{ image_url: media }, { numbers: 'REPLACE', password: 'example' }])
      ).replace('"REPLACE"', exact)
    ],
    'media.jsonl'
  )
  const scan = await scanSessionCompression(file)
  for (const actions of [['redact'], ['redact', 'inline-media']]) {
    const edited = await prepare(file, scan, {
      plan: new Map([[1, actions]]),
      options: defaults,
      keep: new Map()
    })
    const raw = await edited.blob.text()
    assert.ok(raw.includes(exact))
    assert.ok(!raw.includes('example'))
    assert.equal(raw.includes(media), actions.length === 1)
  }
})
test('adjacent distinct large IDs are not duplicate developer records', async () => {
  const make = (id) =>
    JSON.stringify(item('message', { role: 'developer', content: 'context', sequence_id: 'id' })).replace(
      '"id"',
      id
    )
  const file = new File(
    [[make('9007199254740992'), make('9007199254740993'), make('9007199254740993')].join('\n')],
    'ids.jsonl'
  )
  const scan = await scanSessionCompression(file)
  assert.deepEqual(
    scan.rows.map((r) => r.actions.includes('duplicate-records')),
    [false, false, true]
  )
})

test('wait links a namespaced cell, then write_stdin links the separate process handle', async () => {
  const data = bytes(
    context,
    call('exec_command', 'a', { cmd: 'cat demo.txt' }),
    result('a', [{ text: 'Script running with cell ID tab:7' }]),
    call('wait', 'w', { cell_id: 'tab:7' }),
    result('w', 'Process running with session ID proc:7'),
    call('write_stdin', 's', { session_id: 'proc:7' }),
    result('s', 'Process exited with code 0'),
    item('custom_tool_call', {
      name: 'exec',
      call_id: 'pair',
      input: 'tools.lookup();tools.read_file({path:"demo.txt"})'
    }),
    result('pair', 'Script running with cell ID tab:8'),
    call('wait', 'end', { cell_id: 'tab:8' }),
    result('end', 'Script completed'),
    step
  )
  const { result: r, coverage } = await analyzeDetail(data, { shell: false })
  assert.equal(coverage.unlinkedContinuations, 0)
  assert.equal(coverage.unlinkedResults, 0)
  assert.equal(r.processes[0].status, 'completed')
  assert.deepEqual(r.processes[0].continuationCallIds, ['w', 's'])
  assert.equal(r.activity.tools.find((t) => t.callId === 'end').continuationTargetId, 'tool-pair')
})

test('saved helper chains preserve resolved parameters, original source, shell evidence and continuation IDs', async () => {
  const exec = (id, input) => item('custom_tool_call', { name: 'exec', call_id: id, input })
  const source = "await eval(load('read'))(String.raw`fixture.txt`)"
  const data = bytes(
    context,
    exec(
      'init',
      `store('base','git status; cat '); store('run', (async(cmd,options={})=>text(await tools.exec_command({cmd,...options}))).toString());store('read', "async p => await eval(load('run'))(load('base')+p)")`
    ),
    result('init', 'Script completed'),
    exec('start', source),
    result('start', [{ text: 'Process running with session ID sh:12' }]),
    exec(
      'next',
      `store('poll','session_id=>tools.write_stdin({session_id,chars:""})');await eval(load('poll'))('sh:12')`
    ),
    result('next', 'Process exited with code 0'),
    step
  )
  const { result: r, coverage, snapshot } = await parseDetail(new File([data], 'demo.jsonl'))
  assert.deepEqual(coverage, {
    truncatedFields: 0,
    opaqueExecs: 0,
    partialExecs: 0,
    unlinkedContinuations: 0,
    unlinkedResults: 0
  })
  assert.equal(r.processes.length, 1)
  assert.equal(r.processes[0].command, 'git status; cat fixture.txt')
  assert.deepEqual(
    r.fileAudit.reads.map((f) => f.path),
    ['/repo/fixture.txt']
  )
  assert.deepEqual(r.processes[0].continuationCallIds, ['next:0'])
  assert.equal(r.processes[0].status, 'completed')
  const event = r.trajectory.find((e) => e.tool?.callId === 'start:0')
  const view = await inspectTrace(snapshot, event)
  assert.equal(JSON.parse(view.input).cmd, 'git status; cat fixture.txt')
  assert.match(view.raw, /eval\(load/)
  assert.equal(event.refs[0].line, 4)
  const db = await createTimeline()
  const a = await db.analyze(data)
  assert.equal(a.opaqueExecs, 0)
  assert.equal(a.unlinkedContinuations, 0)
  db.dispose()
})

test('printed session IDs link to a parallel batch without assigning shared output to a child', async () => {
  const data = bytes(
    context,
    item('custom_tool_call', {
      name: 'exec',
      call_id: 'many',
      input: 'await Promise.all(["a","b"].map(cmd=>tools.exec_command({cmd})))'
    }),
    result('many', [{ text: '[{"session_id":12},{"session_id":13,"output":"session_id:99"}]' }]),
    call('write_stdin', 'again', { session_id: 13 }),
    result('again', 'Process exited with code 0'),
    call('write_stdin', 'unknown', { session_id: 99 }),
    step
  )
  const db = await createTimeline()
  const a = await db.analyze(data)
  assert.equal(a.unlinkedContinuations, 1)
  assert.equal(a.unlinkedResults, 0)
  assert.equal(a.executions.length, 1)
  assert.deepEqual(
    a.executions[0].sourceRefs.map((r) => r.line),
    [2, 3, 4, 5]
  )
  db.dispose()
  const { result: r, coverage } = await analyzeDetail(data, { shell: false })
  assert.equal(coverage.unlinkedContinuations, 1)
  assert.equal(r.activity.tools.find((t) => t.callId === 'again').continuationTargetId, 'tool-many')
  assert.equal(r.activity.tools.find((t) => t.callId === 'unknown').continuationTargetId, undefined)
  assert.deepEqual(
    r.processes.map((p) => p.status),
    ['unknown', 'unknown']
  )
  assert.ok(r.processes.every((p) => !p.continuationCallIds.length && !p.output))
})

test('a printed id requires an explicit mapping to the command result', async () => {
  const timeline = await createTimeline()
  for (const alias of ['session_id', 'exit_code']) {
    const data = bytes(
      context,
      item('custom_tool_call', {
        name: 'exec',
        call_id: 'a',
        input: `const r=await tools.exec_command({cmd:'git status'});if (r.session_id) text({id:r.${alias}})`
      }),
      result('a', [{ text: 'Script completed' }, { text: '{"id":121}' }]),
      call('write_stdin', 'b', { session_id: 121 }),
      result('b', { exit_code: 0 }),
      step
    )
    const a = await timeline.analyze(data)
    const { result: r, coverage } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, alias === 'session_id' ? 0 : 1)
    assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
    assert.deepEqual(r.processes[0].continuationCallIds, alias === 'session_id' ? ['b'] : [])
  }
  timeline.dispose()
})

test('mixed batches distinguish newly started processes from polled handles and arbitrary metadata', async () => {
  const data = bytes(
    context,
    item('custom_tool_call', {
      name: 'exec',
      call_id: 'mix',
      input: 'tools.exec_command({cmd:"git status"});tools.write_stdin({session_id:2})'
    }),
    result('mix', [
      {
        text: JSON.stringify([
          { label: 'a', result: { chunk_id: 'chunk', session_id: 1, output: '', wall_time_seconds: 0 } },
          { label: 'b', result: { chunk_id: 'chunk', session_id: 2, output: '', wall_time_seconds: 0 } },
          { metadata: { session_id: 3 } },
          { output: { session_id: 4 } }
        ])
      }
    ]),
    ...[1, 2, 3, 4].map((session_id) => call('write_stdin', 'poll' + session_id, { session_id })),
    step
  )
  const db = await createTimeline()
  const a = await db.analyze(data)
  assert.equal(a.unlinkedContinuations, 4)
  const { result: r, coverage } = await analyzeDetail(data, { shell: false })
  assert.equal(coverage.unlinkedContinuations, 4)
  assert.deepEqual(
    r.activity.tools.filter((t) => t.continuationTargetId).map((t) => [t.callId, t.continuationTargetId]),
    [['poll1', 'tool-mix']]
  )
  db.dispose()
})

test('stored functions with unknown string values identify tools without inventing commands', async () => {
  const exec = (call_id, input) => item('custom_tool_call', { name: 'exec', call_id, input })
  const data = bytes(
    context,
    exec('init', "store('run', `async cmd=>tools.exec_command({cmd:'ROOT=${load('missing')} '+cmd})`)"),
    result('init', 'Script completed'),
    exec('a', "eval(load('run'))('git status')"),
    result('a', 'Process running with session ID 123'),
    call('write_stdin', 'more', { session_id: 123 }),
    result('more', { exit_code: 0 }),
    exec('b', "eval(load('run'))('cat unknown')"),
    result('b', 'Script completed'),
    step
  )
  const db = await createTimeline()
  const a = await db.analyze(data)
  const { coverage, result: r } = await analyzeDetail(data, { shell: false })
  for (const stats of [a, coverage]) {
    assert.equal(stats.partialExecs, 2)
    assert.equal(stats.opaqueExecs, 0)
    assert.equal(stats.unlinkedContinuations, 0)
  }
  assert.equal(r.processes.length, 0)
  assert.equal(r.diagnostics.filter((d) => d.code === 'EXEC_PARTIAL_INPUT').length, 1)
  assert.ok(!JSON.stringify(r).includes('\\u0000'))
  db.dispose()
})

test('printing output before a process ID requires an independent final text block', async () => {
  const db = await createTimeline()
  for (const [lines, field, expected] of [
    [['Script completed', 'out', '121'], 'session_id', true],
    [['Script completed', 'out\n121'], 'session_id', false],
    [['Script completed', 'out', '121'], 'exit_code', false],
    [['Script completed', 'out', 'x\n121'], 'session_id', false],
    [['Script completed', 'out', '121', '121'], 'session_id', false],
    [['Script failed', 'out', '121'], 'session_id', false]
  ]) {
    const data = bytes(
      context,
      item('custom_tool_call', {
        name: 'exec',
        call_id: 'a',
        input:
          "const r=await tools.exec_command({cmd:'git status'});text(r.output); if(r.session_id) text(r." +
          field +
          ')'
      }),
      result(
        'a',
        lines.map((text) => ({ text }))
      ),
      call('write_stdin', 'more', { session_id: 121 }),
      result('more', { exit_code: 0 }),
      step
    )
    const a = await db.analyze(data)
    const { result: r, coverage } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, expected ? 0 : 1)
    assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
    assert.deepEqual(r.processes[0].continuationCallIds, expected ? ['more'] : [])
  }
  db.dispose()
})

test('skipped history pages preserve byte positions, duplicate keys and invalid tails', async () => {
  const text = 'a'.repeat(320 * 1024)
  const history = JSON.stringify({ replacement_history: [{ text }] })
  const prefix = JSON.stringify(context) + '\r\n\n'
  const compact = '{"type":"compacted","payload":' + history + '}'
  const last =
    '{"type":"compacted","payload":' +
    history +
    ',"type":"response_item","payload":' +
    JSON.stringify(msg('尾部🦀').payload) +
    '}'
  const invalid = compact.slice(0, -1) + ',bad}'
  const before = prefix + compact + '\r\n' + invalid + '\n'
  const data = Buffer.from(before + last)
  async function* chunks() {
    for (let i = 0; i < data.length; i += 7343) yield data.subarray(i, i + 7343)
  }
  const { result } = await analyzeDetail(chunks(), { shell: false })
  assert.equal(result.source.lineCount, 5)
  assert.equal(result.trajectory.at(-1).preview, '尾部🦀')
  assert.deepEqual(result.trajectory.at(-1).refs, [
    { line: 5, byteStart: Buffer.byteLength(before), byteEnd: data.length }
  ])
  assert.equal(result.diagnostics.filter((x) => x.code === 'JSONL_LINE_INVALID').length, 1)
  await assert.rejects(analyzeDetail(chunks(), { maxRecordBytes: 4096 }), { code: 'RESOURCE_LIMIT' })
  const { snapshot } = await parseDetail(new File([data], 'sample.jsonl'), { shell: false })
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), data)
})

test('zero recorded duration keeps raw evidence and excludes the turn from throughput', async () => {
  const data = bytes(
    context,
    event('user_message', { message: 'start' }),
    msg('x'),
    step,
    event('task_complete', { turn_id: 't', duration_ms: 0, time_to_first_token_ms: 0 })
  )
  const { result, performanceMetrics } = await analyzeDetail(data)
  const { summarizePerformance } = await import('../dist/audit/analytics.js')
  assert.equal(result.performance.turns[0].durationMs, 0)
  assert.deepEqual(performanceMetrics, summarizePerformance(result.performance.turns))
  assert.equal(performanceMetrics.completedTurnCount, 0)
})

test('literal exec and the general decoder agree on values, property order and UTF-16 ranges', async () => {
  const { ExecDecoder } = await import('../dist/exec.js')
  const { auditEngine } = await import('../dist/audit/core.js')
  const general = (source, id) => new ExecDecoder(auditEngine(), true, false, false).decode(source, id)
  const cases = [
    "text(await tools.a({z:'🦀', a:[true, null, -22], z:'中文'}));\n tools.b()",
    'text(await Promise.all([tools.lookup({path:"x"}),tools.wait({cell_id:"a:b"}),]))',
    "await tools.a({args:['one', 'two'],cmd:'it\\'s ok',note:'\\n'})",
    'tools.x({cmd:String.raw`echo \\n`,message:`one\ntwo`})',
    'const rows=await Promise.all([tools.run("🦀"),tools.test()]);for(const row of rows) text(row)',
    'let item = await tools.exec_command({cmd:"echo test"}); text(item.output)',
    'text((await tools.exec_command({cmd:"echo test"})).output)',
    'let item=await tools.exec_command({cmd:"test"}); text(item.session_id)',
    'tools.a();let tools',
    'tools.run({cmd:`git ${name}`})',
    "tools.x({__proto__:'ignore',constructor:0,good:true})",
    'tools.run({cmd:"\\u1234"})',
    'tools.a(); store("v","value"); tools.b({q:load("v")})',
    'tools.x("x") // comment\ntools.y(3.25)',
    "tools.x('" + 'a'.repeat(65536) + "')",
    "tools.x('" + '🦀'.repeat(20000) + "')",
    'tools.x();'.repeat(129)
  ]
  for (const source of cases) {
    const actual = decodeExecSource(source, 'outer')
    const expected = general(source, 'outer')
    assert.deepEqual(actual, expected)
    assert.equal(JSON.stringify(actual), JSON.stringify(expected))
    for (const call of actual.calls) assert.equal(source.slice(call.start, call.end), call.source)
  }
})

test('projected metadata retains counter context and observes body limits', async () => {
  const r = bytes(
    context,
    event('token_count', {
      info: {
        model_context_window: 4096,
        total_token_usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
        last_token_usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
      }
    })
  )
  const { result } = await analyzeDetail(r)
  assert.equal(result.tokenUsage.samples[0].contextWindow, 4096)
  assert.equal(result.tokenUsage.samples[0].turnId, 't')
  await assert.rejects(analyzeDetail(r, { maxRecordBytes: 32 }), { code: 'RESOURCE_LIMIT' })
})

test('detail output fields preserve absence, reference identity and terminal escapes', async () => {
  const data = bytes(
    context,
    call('exec_command', 'used', { cmd: 'git status' }),
    result('used', '\x1b]title\x07\x1b[32mready\x1b[m'),
    call('exec_command', 'missing', { cmd: 'git diff' }),
    step
  )
  const { result: r } = await analyzeDetail(data, { shell: false })
  const [used, missing] = r.processes
  assert.equal(used.output, 'ready')
  for (const key of ['exitCode', 'sessionId', 'cellId']) {
    assert.equal(Object.hasOwn(used, key), true)
    assert.equal(used[key], undefined)
    assert.equal(Object.hasOwn(missing, key), false)
  }
  const t = r.trajectory.find((e) => e.tool?.callId === 'used')
  assert.equal(t.tool, r.activity.tools[0])
  assert.equal(t.refs, t.tool.sourceRefs)
  assert.equal(t.refs[0], used.sourceRefs[0])
  assert.equal(r.trajectory.find((e) => e.step)?.step, r.activity.requests[0])
})

test('late detail pages retain physical indices and command text order', async () => {
  const input = { z: 1, 10: 2, 2: 3, note: '🧩' }
  const data = bytes(
    context,
    ...Array.from({ length: 525 }, (_, i) => [
      call('tool_call', 't' + i, input),
      result('t' + i, { success: true })
    ]).flat(),
    step
  )
  const { result: r } = await analyzeDetail(data, { shell: false })
  assert.equal(r.activity.tools.length, 525)
  const last = r.trajectory.find((e) => e.tool?.callId === 't524')
  assert.equal(last.preview, JSON.stringify(input))
  assert.equal(last.tool, r.activity.tools.at(-1))
  assert.deepEqual(
    last.refs.map((o) => o.line),
    [1050, 1051]
  )
  assert.equal(r.activity.requests[0].toolCallIds.at(-1), 'tool-t524')
})

test('a metadata field beyond the timeline projection still scopes evidence to the same source', async () => {
  const cwd = '/root/' + 'a'.repeat(18000)
  const data = bytes(
    context,
    line('turn_context', { turn_id: 't', cwd }),
    call('read_file', 'read', { path: 'file.rs' }),
    result('read', { success: true }),
    step
  )
  const a = await analyzeDetail(data, { shell: false })
  assert.equal(a.result.fileAudit.reads[0].path, cwd + '/file.rs')
  assert.equal(a.result.fileAudit.reads[0].occurrences[0].sourceRef.line, 3)
})

test('archive previews stop before a split surrogate and edits retain the complete original', async () => {
  const content = 'a'.repeat(319) + '🧩'
  const file = new File([JSON.stringify(msg(content))], 'unicode.jsonl')
  const scan = await scanSessionCompression(file)
  assert.equal(scan.rows[0].detail, 'a'.repeat(319) + '…')
  const out = await prepare(file, scan, { plan: new Map(), keep: new Map(), options: defaults })
  assert.equal(out.blob, file)
  assert.equal(JSON.parse(await out.blob.text()).payload.content[0].text, content)
})

test('record transformation keeps dictionary prototypes, attachment order and JSON metadata', () => {
  const value = JSON.parse(
    '{"type":"response_item","payload":{"type":"function_call_output","items":[{"__proto__":{"x":1},"image_url":"data:image/png;base64,YQ=="}],"output":"before data:audio/ogg;base64,Yg== end","password":"protected"}}'
  )
  const found = []
  const result = processRecord(value, {
    rules: ['redact', 'inline-media'],
    keep: [0],
    previewIndex: 0,
    collect: (v) => found.push(v)
  })
  assert.equal(Object.getPrototypeOf(result.next), Object.prototype)
  assert.equal(Object.getPrototypeOf(result.next.items[0]), null)
  assert.equal(result.next.items[0].__proto__.x, 1)
  assert.deepEqual(found, ['data:image/png;base64,YQ==', 'data:audio/ogg;base64,Yg=='])
  assert.equal(result.preview, found[0])
  assert.equal(result.next.items[0].image_url, found[0])
  assert.equal(result.next.password, '[已隐藏]')
  assert.equal(value.payload.password, 'protected')
  assert.match(result.next.output, /before .*已裁剪.* end/)
})

test('native detail pages retain timestamp fallbacks, response evidence and shared references', async () => {
  const rows = [
    { ...context, timestamp: '1969-12-31T23:59:59.500Z' },
    ...Array.from({ length: 8200 }, (_, i) => ({
      ...step,
      timestamp: i === 8192 ? 'Thu, 01 Jan 1970 00:00:10 GMT' : new Date(i).toISOString()
    }))
  ]
  const input = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n'))
  const { result } = await analyzeDetail(input)
  assert.equal(result.tokenUsage.samples.length, 8200)
  assert.equal(result.performance.turns[0].startedAt, '1969-12-31T23:59:59.500Z')
  const { requests } = result.activity
  const sample = result.tokenUsage.samples[8192]
  assert.equal(requests[8192].spanMs, 10000 - 8191)
  assert.equal(requests[8192].timestamp, sample.timestamp)
  assert.equal(requests[8192].sourceRef, sample.sourceRef)
  assert.equal(sample.responseOnly, true)
  assert.equal(Object.hasOwn(sample, 'contextWindow'), false)
  assert.equal(result.trajectory.find((e) => e.step?.sequence === sample.sequence).step, requests[8192])
})

test('failed or cancelled export leaves the caller’s previous edits intact', async () => {
  const record = item('message', {
    role: 'user',
    content: 'visible',
    internal_chat_message_metadata_passthrough: { hidden: true }
  })
  const source = new File([bytes(record, record)], 'records.jsonl')
  const scan = await scanSessionCompression(source)
  const cache = new Map()
  const edits = { plan: new Map([[1, ['internal-metadata']]]), keep: new Map(), options: defaults }
  const previous = await prepare(source, scan, edits, cache)
  assert.equal(cache.size, 1)
  const before = [...cache]
  edits.plan.set(1, ['conversation-user'])
  edits.plan.set(2, ['conversation-user', 'internal-metadata'])
  await assert.rejects(prepare(source, scan, edits, cache), /不能同时使用/)
  assert.deepEqual([...cache], before)
  edits.plan.set(2, ['internal-metadata'])
  const controller = new AbortController()
  const pending = prepare(source, scan, edits, cache, controller.signal)
  queueMicrotask(() => controller.abort())
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual([...cache], before)
  assert.equal(previous.report.outputBytes, previous.blob.size)
  for (const value of [-1, NaN, 0.5, '3', null]) {
    const stale = structuredClone(scan)
    stale.rows[1].ref.byteStart = value
    await assert.rejects(prepare(source, stale, edits, cache), { code: 'SOURCE_MISMATCH' })
    assert.deepEqual([...cache], before)
  }
})

test('preview preserves the original numeric lexemes and limits image selection to the requested payload', async () => {
  const { previewEdit } = await import('../dist/audit/index.js')
  const photo = 'data:image/png;base64,' + 'A'.repeat(80)
  const original =
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"' +
    photo +
    '"}],"numbers":[9007199254740993,-0,2.00e+12]}}'
  const source = new File([original], 'source.jsonl')
  const scan = await scanSessionCompression(source)
  const view = await previewEdit(source, scan.rows[0], undefined, 0)
  assert.equal(view.image, photo)
  assert.ok(view.before.includes('9007199254740993'))
  assert.ok(view.before.includes('2.00e+12'))
  assert.ok(view.before.includes('-0'))
  assert.equal(view.after, view.before)
})

test('paged API estimates reconcile all counters and never infer a response-only model', () => {
  const sample = { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 0, total: 1 }
  const samples = Array(1025).fill(sample)
  const rates = { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 0 }
  const prices = { unitTokens: 1, models: { m: { rates } } }
  const usage = {
    scope: 'session',
    status: 'available',
    total: { ...sample, input: 1025, total: 1025 },
    samples
  }
  assert.equal(estimateApiCost(usage, prices, 'm').total, 1025)
  for (const value of [NaN, -1, 0.2, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...usage, total: { ...usage.total, total: value } }
    assert.equal(estimateApiCost(invalid, prices, 'm'), undefined)
    const invalidPrice = {
      unitTokens: 1,
      models: { m: { rates, longContext: { minInputTokens: value, rates } } }
    }
    assert.equal(estimateApiCost(usage, invalidPrice, 'm'), undefined)
  }
  samples[1024] = { ...sample, responseOnly: true }
  assert.equal(estimateApiCost(usage, prices, 'm'), undefined)
  samples[1024] = { ...sample, responseOnly: true, model: 'm' }
  assert.equal(estimateApiCost(usage, prices, 'm').total, 1025)
})

test('native exec evidence distinguishes missing leaves, stored inputs and failing parses', async () => {
  const nested = (id, input) => item('custom_tool_call', { name: 'exec', call_id: id, input })
  const source = bytes(
    context,
    nested(
      'set',
      "store('read', 'path => tools.read_file({path, absent: undefined, values:[undefined,+path]})')"
    ),
    nested('get', "eval(load('read'))('src/a.ts')"),
    result('get', 'ok'),
    nested('broken', 'await tools.read_file({'),
    nested('poll', 'const s = 76; await tools.write_stdin({sessionId:s})'),
    step
  )
  const { result: detail, coverage } = await analyzeDetail(source)
  const stored = detail.trajectory.find((e) => e.tool?.callId === 'get:0')
  assert.ok(stored)
  assert.equal(stored.resolvedInput.path, 'src/a.ts')
  assert.equal(Object.hasOwn(stored.resolvedInput, 'absent'), true)
  assert.deepEqual(stored.resolvedInput.values, [undefined, NaN])
  assert.equal(coverage.opaqueExecs, 1)
  assert.ok(detail.diagnostics.some((d) => d.message === 'EXEC_SYNTAX'))
  assert.deepEqual(
    detail.fileAudit.reads.map((f) => f.path),
    ['/repo/src/a.ts']
  )
})

test('detail resumes nonliteral scripts in order and preserves source key order across split CRLF', async () => {
  const batch = (call_id, input) => item('custom_tool_call', { name: 'exec', call_id, input })
  const stamps = ['Thu, 01 Jan 2026 00:00:01 GMT', 'Thu, 01 Jan 2026 00:00:03 GMT']
  const records = [
    context,
    batch('a', "store('f', 's=>tools.exec_command({cmd:s})')"),
    result('a', 'done'),
    { ...batch('b', "const r=await eval(load('f'))('echo x'); text(r.session_id)"), timestamp: stamps[0] },
    {
      ...item('custom_tool_call_output', { call_id: 'b', output: 'Script completed\n42' }),
      timestamp: stamps[1]
    },
    batch('c', 'const id=40+2; await tools.write_stdin({session_id:id})'),
    result('c', { exit_code: 0 }),
    step
  ]
  const data = Buffer.from('\uFEFF' + records.map((r) => JSON.stringify(r)).join('\r\n\n'))
  const detail = (input) => analyzeDetail(input, { shell: false })
  const expected = await detail(data)
  assert.equal(expected.coverage.unlinkedContinuations, 0)
  assert.equal(expected.result.processes[0].command, 'echo x')
  assert.deepEqual(Object.keys(expected.result.processes[0].sourceRefs[0]), ['line', 'byteStart', 'byteEnd'])
  for (const width of [1, 13, 59, 255]) {
    async function* parts() {
      for (let p = 0; p < data.length; p += width) yield data.subarray(p, p + width)
    }
    assert.deepEqual(await detail(parts()), expected)
  }
})

test('detail counts recovered execs once even when selected fields exceed the timeline limit', async () => {
  const exec = (call_id, input, cwd) => item('custom_tool_call', { name: 'exec', call_id, input, cwd })
  const init = exec(
    'init',
    "store('run', `async cmd=>tools.exec_command({cmd:'ROOT=${load('missing')} '+cmd})`)"
  )
  const large = 'x'.repeat(70000)
  for (const paths of [[large], ['/repo', large], [large, large]]) {
    const data = bytes(
      context,
      init,
      ...paths.map((cwd, i) => exec('partial' + i, "eval(load('run'))('cat unknown')", cwd)),
      exec('unknown', 'unknown()', large),
      exec('literal', "tools.read_file({path:'demo'})", large)
    )
    const { result, coverage } = await analyzeDetail(data, { shell: false })
    const notices = result.diagnostics.filter((d) => d.code === 'EXEC_PARTIAL_INPUT')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].sourceRef.line, 3)
    assert.ok(notices[0].message.startsWith('有 ' + paths.length + ' 条 exec'))
    assert.equal(coverage.partialExecs, paths.length)
    assert.equal(coverage.opaqueExecs, 1)
    assert.equal(result.processes.length, 0)
  }
})

test('reused exec IDs preserve the preview, helper input and trace parent of each physical call', async () => {
  const exec = (input) => item('custom_tool_call', { name: 'exec', call_id: 'batch', input })
  const source = new File(
    [
      bytes(
        context,
        exec("store('read','path=>tools.read_file({path})')"),
        exec("eval(load('read'))('first.txt')"),
        exec("eval(load('read'))('second.txt')"),
        exec("tools.exec_command({cmd:'last'})")
      )
    ],
    'trace.jsonl'
  )
  const { result } = await analyzeDetail(source, { shell: false })
  const batches = result.trajectory.filter((e) => e.kind === 'tool')
  const nested = result.trajectory.filter((e) => e.kind === 'subtool')
  assert.deepEqual(
    batches.slice(1).map((e) => e.preview),
    ['read_file', 'read_file', 'exec_command']
  )
  assert.deepEqual(
    nested.map((e) => [e.refs[0].line, e.preview]),
    [
      [3, 'first.txt'],
      [4, 'second.txt'],
      [5, 'last']
    ]
  )
  assert.deepEqual(
    nested.map((e) => e.parentId),
    batches.slice(1).map((e) => e.id)
  )
  assert.deepEqual(
    nested.map((e) => e.resolvedInput),
    [{ path: 'first.txt' }, { path: 'second.txt' }, undefined]
  )
  for (const event of nested.slice(0, 2)) {
    const body = await inspectTrace(source, event)
    assert.deepEqual(JSON.parse(body.input), event.resolvedInput)
  }
  assert.ok(result.diagnostics.some((d) => d.code === 'DUPLICATE_TOOL_CALL'))
})

test('explicit continuation IDs agree for JSON, nested literals, helpers and dynamic expressions', async () => {
  const db = await createTimeline()
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  const session = (id, output) => [call('exec_command', id, { cmd: 'echo ' + id }), result(id, output)]
  const first = session('a', { session_id: 0, cell_id: 'tab:1' })
  const second = session('b', { sessionId: '00', cellId: 'tab:2' })
  try {
    for (const [name, args, target] of [
      ['write_stdin', { session_id: 0 }, 'a'],
      ['write_stdin', { sessionId: '00' }, 'b'],
      ['write_stdin', { session_id: null, sessionId: '00' }, 'b'],
      ['write_stdin', { session_id: 0, sessionId: '00' }, undefined],
      ['write_stdin', { session_id: false, sessionId: '00' }, undefined],
      ['write_stdin', { session_id: 'other', cell_id: 'tab:1' }, undefined],
      ['write_stdin', { session_id: 0, cellId: 'tab:2' }, 'a'],
      ['wait', { session_id: 0, cellId: 'tab:2' }, 'b'],
      ['poll', { session_id: 0, cellId: 'tab:2' }, undefined],
      ['wait', { cell_id: 'tab:1' }, 'a'],
      ['wait', { cell_id: 'tab' }, undefined]
    ]) {
      const json = JSON.stringify(args)
      for (const row of [
        call(name, 'again', args),
        exec('again', 'tools.' + name + '(' + json + ')'),
        exec('again', 'tools.' + name + '(' + JSON.stringify(json) + ')'),
        exec('again', 'let input=' + json + ';tools.' + name + '(input)'),
        exec('again', "eval(load('fn'))(" + json + ')')
      ]) {
        const data = bytes(
          context,
          ...first,
          ...second,
          exec('init', "store('fn','x=>tools." + name + "(x)')"),
          row,
          step
        )
        const a = await db.analyze(data)
        const { result: r, coverage } = await analyzeDetail(data, { shell: false })
        const t = r.activity.tools.find((t) => t.normalizedName === name)
        assert.ok(t)
        assert.equal(a.unlinkedContinuations, target ? 0 : 1)
        assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
        assert.equal(t.continuationTargetId, target && 'tool-' + target)
        assert.deepEqual(
          r.processes.filter((p) => p.continuationCallIds.length).map((p) => p.callId),
          target ? [target] : []
        )
        assert.deepEqual(
          a.executions.filter((e) => e.sourceRefs.some((r) => r.line === 7)).map((e) => e.sourceRefs[0].line),
          target ? [target === 'a' ? 2 : 4] : []
        )
      }
    }
  } finally {
    db.dispose()
  }
})

test('invalid, unresolved and rounded IDs cannot fall back to the only running command', async () => {
  const db = await createTimeline()
  const exec = (input) => item('custom_tool_call', { name: 'exec', call_id: 'more', input })
  try {
    for (const [output, row, linked] of [
      [{ session_id: 9 }, call('write_stdin', 'more', {}), true],
      [{ session_id: 9 }, call('write_stdin', 'more', { session_id: '' }), false],
      [{ session_id: 9 }, call('write_stdin', 'more', { session_id: false }), false],
      [{ session_id: 9 }, call('write_stdin', 'more', { session_id: null }), false],
      [{ session_id: 9 }, exec("tools.write_stdin({session_id:load('unknown')})"), false],
      [
        { session_id: 9 },
        item('function_call', { name: 'write_stdin', call_id: 'more', arguments: '{bad}' }),
        false
      ],
      [
        { session_id: 9 },
        item('function_call', {
          name: 'write_stdin',
          call_id: 'more',
          arguments: JSON.stringify({ chars: 'x'.repeat(300000), session_id: 10 })
        }),
        false
      ],
      [
        { session_id: 9007199254740992 },
        item('function_call', {
          name: 'write_stdin',
          call_id: 'more',
          arguments: '{"session_id":9007199254740993}'
        }),
        false
      ],
      [
        { session_id: '9007199254740993' },
        call('write_stdin', 'more', { session_id: '9007199254740993' }),
        true
      ],
      [{ session_id: 4.25 }, call('write_stdin', 'more', { session_id: 4.25 }), false]
    ]) {
      const data = bytes(context, call('exec_command', 'p', { cmd: 'demo' }), result('p', output), row, step)
      const a = await db.analyze(data)
      const { result: r, coverage } = await analyzeDetail(data, { shell: false })
      assert.equal(a.unlinkedContinuations, linked ? 0 : 1)
      assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
      assert.equal(r.activity.tools.at(-1).continuationTargetId, linked ? 'tool-p' : undefined)
      assert.equal(r.processes[0].continuationCallIds.length, linked ? 1 : 0)
    }
  } finally {
    db.dispose()
  }
})

test('a saved runtime session is evidence only for its own active single command', async () => {
  const db = await createTimeline()
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  const saved = "const r=await tools.exec_command({cmd:'first'});store('job',r.session_id)"
  const poll = exec('again', "tools.write_stdin({session_id:load('job')})")
  const second = [call('exec_command', 'b', { cmd: 'second' }), result('b', { session_id: 202 })]
  try {
    for (const [code, output, extra, linked] of [
      [saved, { session_id: 101 }, [], true],
      [saved, { exit_code: 0 }, [], false],
      [saved, { session_id: 101 }, [exec('change', "store('job',unknown)")], false],
      [saved, { session_id: 101 }, [exec('change', "if(unknown)store('job',202)")], false],
      [saved.replace('await ', ''), { session_id: 101 }, [], false],
      [saved.replace('r.session_id', 'r.exit_code'), { session_id: 101 }, [], false],
      [saved + ";tools.exec_command({cmd:'third'})", { session_id: 101 }, [], false],
      [
        saved,
        { session_id: 101 },
        [call('write_stdin', 'end', { session_id: 101 }), result('end', { exit_code: 0 })],
        false
      ]
    ]) {
      const data = bytes(context, exec('a', code), result('a', output), ...second, ...extra, poll, step)
      const a = await db.analyze(data)
      const { result: r, coverage } = await analyzeDetail(data, { shell: false })
      const t = r.activity.tools.find((t) => t.callId === 'again:0')
      assert.equal(a.unlinkedContinuations, linked ? 0 : 1)
      assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
      assert.equal(t.continuationTargetId, linked ? 'tool-a:0' : undefined)
      assert.deepEqual(
        r.processes.filter((p) => p.continuationCallIds.includes('again:0')).map((p) => p.callId),
        linked ? ['a:0'] : []
      )
    }
    const next = await db.analyze(bytes(context, ...second, poll, step))
    assert.equal(next.unlinkedContinuations, 1)
  } finally {
    db.dispose()
  }
})

test('terminal outcomes and turn aborts clear implicit poll targets in both views', async () => {
  const db = await createTimeline()
  try {
    for (const [fields, extra, expected] of [
      [{ output: { session_id: 12, is_error: true } }, [], 'failed'],
      [{ output: { sessionId: 12, success: false } }, [], 'failed'],
      [{ output: { session_id: 12, status: 'ERROR' } }, [], 'failed'],
      [{ output: { sessionId: 12, status: 'cancelled' } }, [], 'interrupted'],
      [{ output: { session_id: 12, status: 'completed' } }, [], 'completed'],
      [{ output: { session_id: 12 }, exit_code: 0 }, [], 'completed'],
      [{ result: { session_id: 12 }, isError: true }, [], 'failed'],
      [{ output: { session_id: 12 } }, [event('turn_aborted', { turn_id: 't' })], 'interrupted']
    ]) {
      const input = bytes(
        context,
        call('exec_command', 'p', { cmd: 'demo' }),
        item('function_call_output', { call_id: 'p', ...fields }),
        ...extra,
        call('write_stdin', 'next', {}),
        step
      )
      const a = await db.analyze(input)
      const { result: r, coverage } = await analyzeDetail(input, { shell: false })
      assert.equal(a.unlinkedContinuations, 1)
      assert.equal(coverage.unlinkedContinuations, 1)
      assert.equal(r.activity.tools.at(-1).continuationTargetId, undefined)
      assert.equal(r.processes[0].status, expected)
      assert.deepEqual(r.processes[0].continuationCallIds, [])
    }
  } finally {
    db.dispose()
  }
})

test('uncertain writes invalidate saved IDs before the next read, including inside a helper', async () => {
  const db = await createTimeline()
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  const poll = "tools.write_stdin({session_id:load('job')})"
  try {
    for (const [script, linked] of [
      ["if(ext)store('job',77);" + poll, false],
      ["ext&&store('job',77);" + poll, false],
      ["ext?store('job',77):null;" + poll, false],
      ["store('fn',\"()=>{if(ext)store('job',77)}\");eval(load('fn'))();" + poll, false],
      ["if(ext)store('job',77);store('job',7);" + poll, true],
      ["tools.write_stdin({...options,chars:''})", false],
      ['tools.write_stdin({session_id:7,...options})', false],
      ['tools.write_stdin({...options,session_id:7})', true]
    ]) {
      const data = bytes(
        context,
        exec('a', "const r=await tools.exec_command({cmd:'demo'});store('job',r.session_id)"),
        result('a', { session_id: 7 }),
        exec('again', script),
        step
      )
      const a = await db.analyze(data)
      const { result: r } = await analyzeDetail(data, { shell: false })
      assert.equal(a.unlinkedContinuations, linked ? 0 : 1)
      assert.equal(r.activity.tools.at(-1).continuationTargetId, linked ? 'tool-a:0' : undefined)
    }
  } finally {
    db.dispose()
  }
})

test('saved workdirs survive unrelated possible writes and regroup reads without losing any', async () => {
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  for (const [key, preserved] of [
    ["'job:'+index", true],
    ["'ba'+index", false],
    ['key', false]
  ]) {
    const data = bytes(
      context,
      call('exec_command', 'first', { cmd: 'cat demo.txt', workdir: '/other' }),
      result('first', { exit_code: 0 }),
      exec('state', "const dir='/other';store('base',dir);if(external)store(" + key + ',unknown)'),
      exec('second', "const dir=load('base');tools.exec_command({cmd:'cat demo.txt',workdir:dir})"),
      result('second', { exit_code: 0 }),
      step
    )
    const { result: r } = await analyzeDetail(data)
    const { result: unfiltered } = await analyzeDetail(data, { shell: false })
    assert.equal(unfiltered.processes[1].cwd, preserved ? '/other' : '/repo')
    assert.deepEqual(
      r.fileAudit.reads.map((read) => [read.path, read.occurrences.map((o) => o.sourceRef.line)]),
      preserved
        ? [['/other/demo.txt', [2, 5]]]
        : [
            ['/other/demo.txt', [2]],
            ['/repo/demo.txt', [5]]
          ]
    )
  }
})

test('an abort in another turn does not label an earlier command or its file read interrupted', async () => {
  for (const [turn_id, status] of [
    ['t', 'interrupted'],
    ['other', 'unknown']
  ]) {
    const data = bytes(
      context,
      call('exec_command', 'p', { cmd: 'cat demo.txt' }),
      result('p', { session_id: 7 }),
      line('turn_context', { turn_id: 'other' }),
      event('turn_aborted', { turn_id }),
      step
    )
    const { result: r } = await analyzeDetail(data)
    const { result: unfiltered } = await analyzeDetail(data, { shell: false })
    assert.equal(unfiltered.processes[0].status, status)
    assert.equal(r.fileAudit.reads[0].occurrences[0].status, status)
  }
})

test('possible writes cannot turn stale or unknown IDs into process evidence', async () => {
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  const db = await createTimeline()
  const saved = ";tools.write_stdin({session_id:load('job')})"
  const poll = ';tools.write_stdin({session_id:id})'
  try {
    for (const [source, expected] of [
      ["const k='other';if(cond){const k='job';store(k,11)}" + saved, false],
      ["let k='other';if(cond) k='job';store(k,11)" + saved, false],
      ["for(const k of external)store('job',11)" + saved, false],
      ['let id=7;if(cond)id=11' + poll, false],
      ['let id=7;const update=()=>{id=11};if(cond)update()' + poll, false],
      ['let id=7;cond&&(id=11)' + poll, false],
      ['let id=7;id++' + poll, false],
      ['let id=7;({id}=external)' + poll, false],
      ['let id=7;{let id=11}' + poll, true],
      ['let id=11;const go=()=>tools.write_stdin({session_id:id});id=7;go()', true],
      ['const args={session_id:7};const other=args;other.session_id=11;tools.write_stdin(args)', false],
      ['const args={session_id:11};args.session_id=7;tools.write_stdin(args)', true],
      ['const args={};args.session_id=11;tools.write_stdin(args)', false],
      ['const args={session_id:7};if(cond)args.session_id=11;tools.write_stdin(args)', false],
      ['tools.write_stdin({get session_id(){return 7}})', false],
      ["tools.write_stdin(JSON.stringify({session_id:load('unknown')}))", false]
    ]) {
      const data = bytes(
        context,
        call('exec_command', 'a', { cmd: 'first' }),
        result('a', { session_id: 7 }),
        exec('save', "store('job',7)"),
        exec('poll', source),
        step
      )
      const a = await db.analyze(data)
      const { result: r, coverage } = await analyzeDetail(data, { shell: false })
      assert.equal(a.unlinkedContinuations, expected ? 0 : 1, source)
      assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
      assert.equal(r.activity.tools.at(-1).continuationTargetId, expected ? 'tool-a' : undefined, source)
    }
  } finally {
    db.dispose()
  }
})

test('flatMap recovers every command while shared results stay with the batch', async () => {
  const exec = (call_id, input) => item('custom_tool_call', { call_id, name: 'exec', input })
  const batch = (complete) =>
    bytes(
      context,
      exec(
        'run',
        `const jobs=['one','two'].flatMap(cmd=>[tools.exec_command({cmd}),tools.exec_command({cmd:'again '+cmd})])
    const results=await Promise.allSettled(jobs);for(const x of results)text(x)`
      ),
      result('run', [
        { text: 'Script completed' },
        ...[5, 8, 13, 21].map((session_id) => ({
          text: JSON.stringify({
            status: 'fulfilled',
            value: complete ? { chunk_id: 'x', output: '', session_id } : { session_id }
          })
        }))
      ]),
      exec('poll', '[21,5,8,13].map(session_id=>tools.write_stdin({session_id}))'),
      step
    )
  const data = batch(true)
  const { result: r, coverage } = await analyzeDetail(data, { shell: false })
  assert.deepEqual(
    r.processes.map((p) => p.command),
    ['one', 'again one', 'two', 'again two']
  )
  assert.ok(r.processes.every((p) => p.status === 'unknown' && p.continuationCallIds.length === 0))
  const waits = r.activity.tools.filter((t) => t.normalizedName === 'write_stdin')
  assert.equal(waits.length, 4)
  assert.ok(waits.every((t) => t.continuationTargetId === 'tool-run'))
  assert.equal(coverage.unlinkedContinuations, 0)
  const incomplete = await analyzeDetail(batch(false), { shell: false })
  assert.equal(incomplete.coverage.unlinkedContinuations, 4)
  assert.ok(incomplete.result.activity.tools.every((t) => !t.continuationTargetId))
})
