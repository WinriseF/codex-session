import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, gzipSync } from 'node:zlib'
import { createTimeline, timelineFile, timelineSnapshot, createEngine } from '../dist/index.js'
const stamp = (ms) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()
const row = (ms, type, payload) => JSON.stringify({ timestamp: stamp(ms), type, payload })
const event = (ms, type, data = {}) => row(ms, 'event_msg', { type, ...data })
const item = (ms, type, data = {}) => row(ms, 'response_item', { type, ...data })
const context = (ms = 0, id = 'one', model = 'm') =>
  row(ms, 'turn_context', { turn_id: id, cwd: 'C:\\Demo/', model })
const step = (ms, id = 'one', model = 'm') =>
  row(ms, 'token_usage_record', { turn_id: id, model, usage: { total_tokens: 100, output_tokens: 20 } })
const call = (ms, id, name = 'exec_command', args = '{}') =>
  item(ms, 'function_call', { call_id: id, name, arguments: args })
const result = (ms, id, output) => item(ms, 'function_call_output', { call_id: id, output })
const bytes = (...rows) => Buffer.from(rows.join('\n'))
const utc = (s) => s.slice(0, 10)
test('parallel calls clip to the model window, keep evidence, and recover out-of-order output', async () => {
  const db = await createTimeline({ day: utc })
  const raw = bytes(
    context(),
    event(10, 'user_message'),
    result(50, 'a', { wall_time_seconds: 0.05 }),
    call(0, 'a'),
    call(20, 'b'),
    result(70, 'b', {}),
    step(60),
    event(80, 'task_complete', { turn_id: 'one', duration_ms: 70 })
  )
  const a = await db.analyze(raw)
  assert.equal(a.executions.length, 2)
  assert.deepEqual(
    a.executions[0].sourceRefs.map((r) => r.line),
    [4, 3]
  )
  assert.equal(a.toolDurationMs, 70)
  assert.deepEqual(a.requests, [
    { spanMs: 50, toolCallCount: 2, toolExecutionCount: 2, timedToolExecutionCount: 2, toolDurationMs: 50 }
  ])
  db.put(timelineFile('a', a))
  assert.equal(db.query().activity.toolTimeShare, 1)
  for (const [compression, pack] of [
    ['gzip', gzipSync],
    ['zstd', zstdCompressSync]
  ]) {
    const encoded = pack(raw)
    async function* one() {
      for (const b of encoded) yield Uint8Array.of(b)
    }
    assert.deepEqual(await db.analyze({ input: one(), compression }), { ...a, sizeBytes: encoded.length })
  }
  db.dispose()
})
test('nested calls share one execution and continuation links by handle', async () => {
  const db = await createTimeline({ decodeExec: () => [{ name: 'web' }, { name: 'read_file' }] })
  const a = await db.analyze(
    bytes(
      context(),
      item(100, 'custom_tool_call', { name: 'exec', call_id: 'outer', input: 'never evaluated' }),
      item(800, 'custom_tool_call_output', {
        call_id: 'outer',
        output: [
          { type: 'input_image', image_url: 'x'.repeat(100000) },
          { type: 'input_text', text: 'Script completed\nWall time 0.2 seconds' }
        ]
      }),
      call(900, 'b'),
      result(1200, 'b', { session_id: 42 }),
      call(1500, 'c', 'write_stdin', '{"session_id":42}'),
      result(1800, 'c', {}),
      step(2000)
    )
  )
  assert.equal(a.executions.length, 2)
  assert.deepEqual(a.executions[0].names, ['web', 'read_file'])
  assert.equal(a.executions[0].durationMs, 200)
  assert.equal(a.executions[1].durationMs, 900)
  assert.equal(a.requests[0].toolCallCount, 3)
  assert.equal(a.requests[0].toolDurationMs, 1100)
  assert.equal(a.unlinkedContinuations, 0)
  db.dispose()
})
test('filtered daily/project buckets and percentiles use raw turn samples, physical storage counted once', async () => {
  const db = await createTimeline({ day: utc })
  const d = 86400000
  const a = await db.analyze(
    bytes(
      context(),
      event(2000, 'agent_message'),
      step(3000),
      event(4000, 'task_complete', { turn_id: 'one', time_to_first_token_ms: 1000 }),
      context(d, 'two', 'n'),
      item(d + 2000, 'message', { role: 'assistant' }),
      step(d + 3000, 'two', 'n'),
      event(d + 4000, 'turn_aborted', { turn_id: 'two' })
    )
  )
  assert.deepEqual(
    a.turns.map((t) => t.firstResponseSource),
    ['recorded', 'correlated']
  )
  const file = timelineFile('f', a)
  db.put({ ...file, total: 225 })
  const all = db.query({ project: 'c:/demo' })
  assert.equal(all.total.total, 200)
  assert.equal(all.activeDays, 2)
  assert.equal(all.projects[0].sessionCount, 1)
  assert.equal(all.fileProjects[0].count, 1)
  assert.equal(all.performance.firstResponseP50Ms, 1000)
  assert.equal(all.performance.firstResponseP95Ms, 2000)
  assert.equal(all.performance.outputTokensPerSecond, 5)
  assert.equal(db.query().total.total, 225)
  assert.equal(db.query().daily[1].unallocated, 25)
  const day = db.query({ dateFrom: '2026-01-02', model: 'n' })
  assert.equal(day.total.total, 100)
  assert.equal(day.performance.firstResponseAverageMs, 2000)
  assert.equal(db.query({ dateTo: '2025-12-31' }).sourceIds.length, 0)
  assert.throws(() => db.query({ dateFrom: '2026-02-29' }), { code: 'RESOURCE_LIMIT' })
  assert.throws(() => db.put({ ...file, size: -1 }), { code: 'RESOURCE_LIMIT' })
  assert.equal(db.query().total.total, 225)
  assert.equal(db.remove('f'), true)
  assert.equal(db.query().performance.firstResponseP50Ms, null)
  db.dispose()
})
test('project and daily totals preserve alternating models and nonadjacent steps', async () => {
  const db = await createTimeline({ day: utc })
  try {
    const file = timelineFile('one', await db.analyze(bytes(context(), step(1))))
    const point = (cwd, model, ms, n) => ({
      ...file.samples[0],
      cwd,
      model,
      timestamp: ms == null ? undefined : stamp(ms),
      input: n,
      freshInput: n,
      output: 0,
      total: n
    })
    const samples = [
      point('/a', 'm', 4, 1),
      point('/a', 'n', 6, 2),
      point('/a', 'm', 1, 4),
      point('/b', 'm', 3, 8),
      point('/a', 'm', 86400000, 16),
      point('/a', 'm', 2, 32),
      point('/a', 'm', null, 64)
    ]
    db.put({ ...file, samples, total: 127 })
    const totals = (rows) => rows.map((r) => [r.key, r.total, r.sessionCount])
    const all = db.query()
    assert.deepEqual(totals(all.projects), [
      ['/a', 119, 1],
      ['/b', 8, 1]
    ])
    assert.deepEqual(totals(all.daily), [
      ['2026-01-01', 47, 1],
      ['2026-01-02', 16, 1]
    ])
    assert.equal(all.daily[0].lastUsedAt, stamp(6))
    const filtered = db.query({ project: '/a', model: 'm', dateTo: '2026-01-01' })
    assert.deepEqual(totals(filtered.daily), [['2026-01-01', 37, 1]])
    assert.equal(filtered.projects[0].lastUsedAt, stamp(4))
    assert.equal(filtered.activity.requestCount, 3)
    assert.equal(db.query({ model: 'n' }).total.total, 2)
  } finally {
    db.dispose()
  }
})

test('repeated queries retain timestamp tie breaks and replace derived file data together', async () => {
  const db = await createTimeline({ day: () => '2026-01-01' })
  try {
    const file = timelineFile('one', await db.analyze(bytes(context(), step(1))))
    const point = (timestamp) => ({ ...file.samples[0], timestamp })
    const laterText = '2026-01-01T08:00:00+08:00'
    const samples = [point(laterText), point('2026-01-01T00:00:00Z'), point('unknown')]
    const end = '2026-01-01T00:01:00Z'
    db.put({ ...file, samples, total: 310, endedAt: end })
    const all = db.query()
    assert.equal(all.unallocatedTokens, 10)
    assert.equal(all.projects[0].lastUsedAt, end)
    assert.equal(all.daily[0].lastUsedAt, end)
    const filtered = db.query({ model: 'm' })
    assert.equal(filtered.unallocatedTokens, 0)
    assert.equal(filtered.daily[0].lastUsedAt, laterText)
    assert.equal(filtered.projects[0].lastUsedAt, laterText)
    assert.deepEqual(db.query(), all)
    assert.throws(() => db.put({ ...file, size: -1 }), { code: 'RESOURCE_LIMIT' })
    assert.deepEqual(db.query(), all)
    db.put({ ...file, samples: [point('no-zone-b'), point('no-zone-a')], total: 1 })
    const updated = db.query()
    assert.equal(updated.unallocatedTokens, 0)
    assert.equal(updated.total.total, 200)
    assert.equal(updated.projects[0].lastUsedAt, 'no-zone-b')
    assert.equal(updated.daily[0].lastUsedAt, 'no-zone-b')
  } finally {
    db.dispose()
  }
})

test('live suffix snapshots replace the resident file atomically and never finalize partial lines twice', async () => {
  const db = await createTimeline({ day: utc })
  const tail = db.follow('active')
  const data = bytes(
    context(),
    call(1, 'a'),
    result(2, 'a', {}),
    step(3),
    event(4, 'task_complete', { turn_id: 'one' })
  )
  assert.equal(await tail.append(0, data.subarray(0, 5)), null)
  await tail.append(5, data.subarray(5, -2))
  assert.equal(db.query().total.total, 100)
  await assert.rejects(tail.append(0, data), { code: 'OFFSET_MISMATCH' })
  const value = await tail.append(tail.bytesRead, data.subarray(-2))
  assert.deepEqual(value, await db.analyze(data, { sourceId: 'active' }))
  assert.equal(db.query().performance.completedTurnCount, 1)
  await assert.rejects(tail.append(tail.bytesRead, { input: Buffer.from('bad'), compression: 'zstd' }), {
    code: 'DECOMPRESSION_FAILED'
  })
  assert.equal(db.query().total.total, 100)
  db.dispose()
})
test('large tool strings are bounded without changing token counters or retaining private bodies', async () => {
  const raw = bytes(context(), call(1, 'a'), result(2, 'a', 'private'.repeat(300000)), step(3))
  const db = await createTimeline()
  const engine = await createEngine()
  const a = await db.analyze(raw)
  assert.deepEqual(a.summary, await engine.summarize(raw))
  assert.equal(a.truncatedFields, 1)
  assert.ok(!JSON.stringify(a).includes('private'))
  const file = timelineFile('x', a)
  db.put({ ...file, samples: Array(1000).fill(file.samples[0]) })
  assert.equal(db.query().total.total, 100000)
  db.clear()
  assert.deepEqual(db.query().sourceIds, [])
  db.dispose()
  engine.dispose()
})

test('public decoded chunks outlive subsequent WASM pages and enforce a per-input limit', async () => {
  const { decodeInput } = await import('../dist/index.js')
  const raw = Buffer.concat([Buffer.alloc(131072, 1), Buffer.alloc(131072, 2), Buffer.alloc(131072, 3)])
  const data = {
    input: zstdCompressSync(raw),
    compression: 'zstd',
    zstdWasm: (await import('node:fs')).readFileSync('dist/zstd.wasm')
  }
  assert.deepEqual(Buffer.concat(await Array.fromAsync(decodeInput(data))), raw)
  await assert.rejects(Array.fromAsync(decodeInput({ ...data, maxDecodedBytes: raw.length - 1 })), {
    code: 'RESOURCE_LIMIT'
  })
})

test('continuations contribute once per touched step and do not invent another logical call', async () => {
  const db = await createTimeline({ decodeExec: () => [{ name: 'exec_command' }] })
  const data = bytes(
    context(),
    item(1, 'custom_tool_call', { name: 'exec', input: 'opaque', call_id: 'x' }),
    item(3, 'custom_tool_call_output', {
      call_id: 'x',
      output: [{ text: 'Wall time 0.002 seconds' }, { text: 'Process running with session ID 17' }]
    }),
    step(4),
    call(5, 'next', 'write_stdin'),
    result(9, 'next', 'Process exited with code 0'),
    step(10)
  )
  const a = await db.analyze(data)
  assert.equal(a.unlinkedContinuations, 0)
  assert.equal(a.executions.length, 1)
  assert.deepEqual(
    a.requests.map((r) => [r.toolCallCount, r.toolExecutionCount, r.toolDurationMs]),
    [
      [1, 1, 3],
      [0, 1, 5]
    ]
  )
  db.dispose()
})
test('shared output cannot bind a continuation to one of several possible commands', async () => {
  const db = await createTimeline({
    decodeExec: () => [{ name: 'exec_command' }, { name: 'write_stdin', input: { session_id: 99 } }]
  })
  const a = await db.analyze(
    bytes(
      context(),
      item(1, 'custom_tool_call', { name: 'exec', input: 'opaque', call_id: 'x' }),
      result(3, 'x', { session_id: 17 }),
      step(4),
      call(5, 'next', 'write_stdin', '{"session_id":17}'),
      result(9, 'next', {}),
      step(10)
    )
  )
  assert.equal(a.unlinkedContinuations, 2)
  assert.equal(a.requests[1].toolExecutionCount, 0)
  db.dispose()
})

test('cache entries derive visible output and disposed followers cannot repopulate a timeline', async () => {
  const db = await createTimeline()
  const data = bytes(context(), step(10))
  const file = timelineFile('test', await db.analyze(data))
  delete file.samples[0].visibleOutput
  db.put(file)
  assert.equal(db.query().total.visibleOutput, 20)
  const tail = db.follow('test')
  tail.dispose()
  await assert.rejects(tail.append(0, data), { code: 'DISPOSED' })
  const other = db.follow('other')
  db.dispose()
  await assert.rejects(other.append(0, data), { code: 'DISPOSED' })
})

test('result blocks allow plain strings and only the direct nested timing envelope is projected', async () => {
  const db = await createTimeline()
  const a = await db.analyze(
    bytes(
      context(),
      call(0, 'a'),
      result(4, 'a', ['Wall time 0.002 seconds']),
      call(5, 'b'),
      result(9, 'b', { data: { wallTimeSeconds: 0.003, data: { status: 'x'.repeat(20000) } } }),
      step(10)
    )
  )
  assert.equal(a.summary.invalidRecords, 0)
  assert.deepEqual(
    a.executions.map((t) => t.durationMs),
    [2, 3]
  )
  db.dispose()
})

test('standalone timeline imports mixed sources once and ranks physical files under the same filters', async () => {
  const db = await createTimeline({ day: utc })
  const raw = bytes(context(), step(1))
  const gz = gzipSync(raw)
  const zst = zstdCompressSync(bytes(context(86400000, 'two', 'n'), step(86400001, 'two', 'n')))
  let reads = 0
  const sources = [
    { sourceId: 'z', input: { input: zst, compression: 'zstd' } },
    { sourceId: 'g', input: { input: gz, compression: 'gzip' } },
    { sourceId: 'b', input: raw, sizeBytes: 100 * 1024 ** 2 },
    { sourceId: 'a', input: raw, sizeBytes: 100 * 1024 ** 2 }
  ]
  const report = await db.import(
    sources.map((s) => ({
      ...s,
      input() {
        reads++
        return s.input
      }
    }))
  )
  assert.equal(report.length, 4)
  assert.equal(report[1].bytesRead, raw.length)
  assert.equal(report[1].sizeBytes, gz.length)
  assert.equal(report[1].stepCount, 1)
  const all = db.query()
  assert.equal(all.storage.totalBytes, zst.length + gz.length + 200 * 1024 ** 2)
  assert.equal(all.storage.largeCount, 2)
  assert.equal(all.storage.p95Bytes, 100 * 1024 ** 2)
  assert.equal(all.storage.buckets[4].count, 2)
  assert.equal(all.storage.medianBytes, (Math.max(gz.length, zst.length) + 100 * 1024 ** 2) / 2)
  assert.deepEqual(db.storageRanking({ limit: 1, offset: 1 }), [
    { sourceId: 'b', sizeBytes: 100 * 1024 ** 2 }
  ])
  const day = { dateFrom: '2026-01-02' }
  assert.equal(db.query(day).storage.totalBytes, zst.length)
  assert.deepEqual(db.storageRanking(day), [{ sourceId: 'z', sizeBytes: zst.length }])
  assert.equal(db.query({ model: 'none' }).storage.averageBytes, null)
  assert.throws(() => db.storageRanking({ limit: 1001 }), { code: 'RESOURCE_LIMIT' })
  assert.throws(() => db.query({ dateTo: '2026-01-01', ...day }), { code: 'RESOURCE_LIMIT' })
  assert.equal(reads, 4)
  db.dispose()
})

test('timeline refuses competing mutations, cancelled imports and unsafe cached counts without replacing good data', async () => {
  const db = await createTimeline()
  const raw = bytes(context(), step(1))
  const file = timelineFile('a', await db.analyze(raw))
  db.put(file)
  file.samples[0].output = 2 ** 53
  assert.throws(() => db.put(file), { code: 'RESOURCE_LIMIT' })
  const ctrl = new AbortController()
  let checked = false
  await assert.rejects(
    db.import([{ sourceId: 'a', input: raw, sizeBytes: 1 }], {
      signal: ctrl.signal,
      onProgress() {
        assert.throws(() => db.clear(), { code: 'ENGINE_BUSY' })
        checked = true
        ctrl.abort()
      }
    }),
    { code: 'ABORTED' }
  )
  assert.equal(checked, true)
  await assert.rejects(
    db.import([
      { sourceId: 'b', input: raw },
      { sourceId: 'a', input: Buffer.from('!') }
    ]),
    { code: 'NO_CODEX_RECORDS' }
  )
  assert.equal(db.query().storage.totalBytes, 2 * raw.length)
  const tail = db.follow('a')
  const running = db.import([{ sourceId: 'a', input: new ReadableStream() }])
  await assert.rejects(tail.append(0, raw), { code: 'ENGINE_BUSY' })
  db.dispose()
  await assert.rejects(running, { code: 'ABORTED' })
})

test('a suffix can invalidate a provisional first record without leaving stale totals', async () => {
  const db = await createTimeline()
  const live = db.follow('file')
  const data = bytes(step(1))
  await live.append(0, data)
  assert.equal(db.query().total.total, 100)
  const progress = []
  assert.equal(
    await live.append(data.length, Buffer.from('!'), { onProgress: (n) => progress.push(n) }),
    null
  )
  assert.equal(progress.at(-1), data.length + 1)
  assert.deepEqual(db.query().sourceIds, [])
  await live.append(live.bytesRead, Buffer.concat([Buffer.from('\n'), data]))
  assert.equal(db.query().total.total, 100)
  live.dispose()
  db.dispose()
})

test('a stalled follower cannot race a clear or replacement', async () => {
  const db = await createTimeline()
  const live = db.follow('a')
  const next = live.append(0, new ReadableStream())
  assert.throws(() => db.clear(), { code: 'ENGINE_BUSY' })
  await assert.rejects(db.import([]), { code: 'ENGINE_BUSY' })
  live.dispose()
  await assert.rejects(next, { code: 'ABORTED' })
  db.clear()
  db.dispose()
})

test('built-in static exec decoder sees call sites without evaluating logged statements', async () => {
  const db = await createTimeline()
  const program = [
    'throw new Error("must never execute")',
    'const ignored = () => tools.hidden()',
    'const sample = "tools.also_hidden()"',
    'await Promise.all([1,2].map(n => tools.exec_command({cmd:n})))',
    'await tools["read_file"]({path:"ignored"})',
    '// tools.comment()'
  ].join(';\n')
  const data = bytes(
    context(),
    item(1, 'custom_tool_call', { name: 'exec', input: program, call_id: 'a' }),
    result(4, 'a', {}),
    step(5)
  )
  const a = await db.analyze(data)
  assert.equal(a.opaqueExecs, 0)
  assert.deepEqual(a.executions[0].names, ['exec_command', 'exec_command', 'read_file'])
  assert.equal(a.requests[0].toolExecutionCount, 1)
  const plain = await createTimeline({ decodeExec: false })
  assert.equal((await plain.analyze(data)).opaqueExecs, 1)
  plain.dispose()
  for (const input of [
    'tools[dynamicName]()',
    'const tools={}; tools.fake()',
    'tools.malformed(',
    'function unused(){ tools.hidden() }',
    'items.map(tools=>tools.shadowed())'
  ]) {
    const a = await db.analyze(
      bytes(context(), item(1, 'custom_tool_call', { name: 'exec', input, call_id: 'a' }), step(5))
    )
    assert.equal(a.opaqueExecs, 1)
    assert.deepEqual(a.executions[0].names, ['exec'])
  }
  db.dispose()
})

test('the static decoder binds a literal continuation handle among parallel commands', async () => {
  const db = await createTimeline()
  const data = bytes(
    context(),
    call(1, 'one'),
    result(2, 'one', { session_id: 11 }),
    call(3, 'two'),
    result(4, 'two', { session_id: 22 }),
    item(5, 'custom_tool_call', {
      name: 'exec',
      input: 'await tools.write_stdin({session_id:11,chars:""})',
      call_id: 'continue'
    }),
    result(8, 'continue', 'Process exited with code 0'),
    step(10)
  )
  const a = await db.analyze(data)
  assert.equal(a.executions.length, 2)
  assert.equal(a.executions[0].end, Date.parse(stamp(8)))
  assert.equal(a.executions[1].end, Date.parse(stamp(4)))
  db.dispose()
})

test('bounded static expansion preserves logical call counts and shared wall time', async () => {
  const db = await createTimeline()
  const check = async (source, expected) => {
    const a = await db.analyze(
      bytes(
        context(),
        item(1, 'custom_tool_call', { name: 'exec', input: source, call_id: 'x' }),
        result(7, 'x', {}),
        step(8)
      )
    )
    assert.deepEqual(a.executions[0].names, expected)
    assert.equal(a.requests[0].toolCallCount, expected.length)
    assert.equal(a.requests[0].toolExecutionCount, 1)
    assert.equal(a.requests[0].toolDurationMs, 6)
  }
  await check("const read=path=>tools.read_file({path}); await read('a'); await read('b')", [
    'read_file',
    'read_file'
  ])
  await check(
    "const files=[{path:'a'},{path:'b'},{path:'c'}]; await Promise.all(files.map(({path})=>tools.read_file({path})))",
    Array(3).fill('read_file')
  )
  await check(
    'for(const n of [1,2]){const r=await tools.lookup({n}); if(!r.missing) await tools.inspect({n})}',
    ['lookup', 'inspect', 'lookup', 'inspect']
  )
  await check("let a=['a'];" + 'a=a.concat(a);'.repeat(32) + 'tools.fake({a})', ['exec'])
  db.dispose()
})

test('timeline sorts whole files after filtering and exposes the top-five and top-ten byte totals', async () => {
  const db = await createTimeline()
  for (let n = 1; n <= 12; n++)
    db.put({
      id: String(n),
      size: n,
      models: [],
      samples: [],
      turns: [],
      total: 13 - n,
      startedAt: stamp(n),
      endedAt: stamp(30 - n)
    })
  db.put({ id: 'undated', size: 0, models: [], samples: [], turns: [] })
  const storage = db.query().storage
  assert.equal(storage.top5Bytes, 50)
  assert.equal(storage.top10Bytes, 75)
  for (const [order, id] of Object.entries({
    largest: '12',
    newest: '12',
    oldest: '1',
    duration: '1',
    steps: '12',
    tokens: '1',
    smallest: '1'
  })) {
    assert.equal(db.storageRanking({ order, minBytes: 1, limit: 1 })[0].sourceId, id)
  }
  assert.equal(db.storageRanking({ order: 'oldest', offset: 12 })[0].sourceId, 'undated')
  db.dispose()
})

test('an observed turn without output does not report a token rate', async () => {
  const db = await createTimeline()
  await db.import([
    {
      sourceId: 'a',
      input: bytes(context(), event(30, 'task_complete', { turn_id: 'one', duration_ms: 30 }))
    }
  ])
  assert.equal(db.query().performance.outputTokensPerSecond, null)
  db.dispose()
})

test('single session metrics and project attribution are computed by the same Rust engine as the dashboard', async () => {
  const db = await createTimeline({ day: utc })
  const data = bytes(
    context(),
    event(5, 'user_message'),
    call(10, 'a'),
    result(20, 'a', { exit_code: 0 }),
    row(40, 'token_usage_record', {
      turn_id: 'one',
      usage: {
        input_tokens: 80,
        cached_input_tokens: 20,
        output_tokens: 20,
        reasoning_output_tokens: 5,
        total_tokens: 100
      }
    }),
    event(50, 'task_complete', { turn_id: 'one', duration_ms: 45, time_to_first_token_ms: 7 })
  )
  const a = await db.analyze(data)
  assert.equal(a.activity.visibleOutputTokens, 15)
  assert.equal(a.activity.reasoningShareOfOutput, 0.25)
  assert.equal(a.performance.firstResponseP95Ms, 7)
  const file = timelineFile('one', a)
  db.put(file)
  const all = db.query()
  assert.equal(all.cacheRate, 0.25)
  assert.equal(all.outputPerStep, 20)
  assert.deepEqual(all.performance, a.performance)
  const samples = ['a', 'b', 'b', 'a'].map((cwd) => ({ ...file.samples[0], model: 'm', cwd }))
  db.put({ ...file, models: [], cwd: null, samples, total: 400 })
  assert.deepEqual(db.query({ model: 'm' }).fileProjects, [{ key: 'b', bytes: data.length, count: 1 }])
  assert.equal(db.query({ project: 'a' }).total.total, 200)
  assert.equal(db.query({ model: 'missing' }).cacheRate, null)
  assert.equal(db.query({ model: 'missing' }).outputPerStep, null)
  db.dispose()
})

test('paged timeline commands preserve empty arrays and multibyte event and sample boundaries', async () => {
  const timeline = await createTimeline()
  try {
    const count = 2051
    const events = Array.from({ length: count }, (_, i) => call(i, '工具😀' + i))
    const samples = Array.from({ length: count }, (_, i) => step(i, '回合' + i, '模型😀' + (i % 3)))
    const calls = await timeline.analyze(bytes(...events))
    assert.equal(calls.executions.length, count)
    assert.equal(calls.requests.length, 0)
    const usage = await timeline.analyze(bytes(...samples))
    assert.equal(usage.requests.length, count)
    assert.equal(usage.executions.length, 0)
    const combined = await timeline.analyze(bytes(...events, ...samples))
    assert.equal(combined.executions.length, count)
    assert.equal(combined.requests.length, count)
    assert.equal(combined.summary.tokenUsage.steps[1024].model, '模型😀1')
  } finally {
    timeline.dispose()
  }
})

test('model filtering never assigns an unknown turn to the last model, including cache replay', async () => {
  const db = await createTimeline()
  try {
    const input = bytes(
      event(0, 'task_started', { turn_id: 'unknown' }),
      event(1000, 'task_complete', { turn_id: 'unknown', duration_ms: 1000, time_to_first_token_ms: 999 }),
      context(2000, 'a', 'one'),
      step(2010, 'a', 'one'),
      event(2020, 'task_complete', { turn_id: 'a', duration_ms: 20, time_to_first_token_ms: 5 }),
      context(3000, 'b', 'two'),
      step(3020, 'b', 'two'),
      event(3030, 'task_complete', { turn_id: 'b', duration_ms: 30, time_to_first_token_ms: 15 })
    )
    const check = () => {
      assert.equal(db.query().performance.turnCount, 3)
      const { performance: p } = db.query({ model: 'two' })
      assert.equal(p.turnCount, 1)
      assert.equal(p.firstResponseAverageMs, 15)
      assert.equal(p.firstResponseP95Ms, 15)
      assert.equal(p.averageTurnDurationMs, 30)
    }
    await db.import([{ sourceId: 'file', input }])
    check()
    const cache = timelineFile('file', await db.analyze(input))
    db.clear()
    db.put(structuredClone(cache))
    check()
  } finally {
    db.dispose()
  }
})

test('cell IDs retain namespaces and refer to whole scripts, even for non-shell and shared calls', async () => {
  const db = await createTimeline()
  const a = await db.analyze(
    bytes(
      context(),
      item(1, 'custom_tool_call', { name: 'exec', call_id: 'one', input: 'tools.lookup({})' }),
      result(2, 'one', [{ text: 'Script running with cell ID ab:1' }]),
      item(3, 'custom_tool_call', { name: 'exec', call_id: 'two', input: 'tools.a(); tools.b()' }),
      result(4, 'two', { cell_id: 'ab:2' }),
      call(5, 'first', 'wait', '{"cell_id":"ab:1"}'),
      result(6, 'first', 'Script completed'),
      call(7, 'second', 'wait', '{"cell_id":"ab:2"}'),
      result(8, 'second', 'Script completed'),
      call(9, 'wrong', 'wait', '{"cell_id":"ab"}'),
      step(10)
    )
  )
  assert.equal(a.unlinkedContinuations, 1)
  assert.equal(a.unlinkedResults, 0)
  assert.deepEqual(
    a.executions.map((e) => e.end),
    [6, 8].map((ms) => Date.parse(stamp(ms)))
  )
  db.dispose()
})

const execRow = (id, input) => item(1, 'custom_tool_call', { name: 'exec', call_id: id, input })
test('stored helpers are scoped to one source, respect overwrites and cannot execute logged JS', async () => {
  const db = await createTimeline()
  const run = execRow('run', "await eval(load('fn'))('hello')")
  const store = execRow('set', "store('fn','v => tools.log({v})')")
  const a = await db.analyze(
    bytes(
      context(),
      store,
      run,
      execRow('update', "store('fn',load('fn').replace('log','lookup'))"),
      execRow('b', "const fn=eval(load('fn'));fn(123)"),
      execRow('overwrite', "store('fn',dynamic)"),
      execRow('c', "eval(load('fn'))()"),
      step(9)
    )
  )
  assert.deepEqual(
    a.executions.map((e) => e.names[0]),
    ['exec', 'log', 'exec', 'lookup', 'exec', 'exec']
  )
  assert.equal((await db.analyze(bytes(context(), run, step(5)))).opaqueExecs, 1)
  const bad = await db.analyze(
    bytes(
      context(),
      execRow('js', "store('fn', 'globalThis.__sessionExecuted = true; tools.invalid()')"),
      run,
      execRow('loop', `store('fn',"v=>eval(load('fn'))(v)")`),
      execRow('repeat', "eval(load('fn'))(42)"),
      execRow('shadow', "const load=()=> 'v=>tools.fake()'; eval(load('fn'))()"),
      step(5)
    )
  )
  assert.equal(globalThis.__sessionExecuted, undefined)
  assert.deepEqual(
    bad.executions.map((e) => e.names[0]),
    Array(5).fill('exec')
  )
  assert.equal(bad.opaqueExecs, 3)
  db.dispose()
})

test('a provisional store is rolled back if an append invalidates the line', async () => {
  const db = await createTimeline()
  const live = db.follow('stream')
  const data = bytes(
    context(),
    execRow('a', "store('fn','()=>tools.first()')"),
    execRow('b', "store('fn','()=>tools.second()')")
  )
  await live.append(0, data)
  const next = await live.append(data.length, Buffer.from('!\n' + execRow('c', "eval(load('fn'))()")))
  assert.deepEqual(next.executions.at(-1).names, ['first'])
  live.dispose()
  db.dispose()
})

test('one response to concurrent polls has source links but cannot settle two independent commands', async () => {
  const db = await createTimeline()
  for (const early of [false, true]) {
    const answer = result(8, 'poll', 'Process exited with code 0')
    const a = await db.analyze(
      bytes(
        context(),
        call(1, 'one'),
        result(2, 'one', { session_id: 1 }),
        call(3, 'two'),
        result(4, 'two', { session_id: 2 }),
        ...(early ? [answer] : []),
        execRow('poll', 'await Promise.all([1,2].map(session_id=>tools.write_stdin({session_id})))'),
        ...(!early ? [answer] : []),
        step(10)
      )
    )
    assert.equal(a.unlinkedContinuations, 0)
    assert.equal(a.unlinkedResults, 0)
    assert.equal(a.executions.length, 2)
    for (const e of a.executions) {
      assert.equal(e.sourceRefs.length, 4)
      assert.equal(e.sourceRefs.at(-1).line, early ? 6 : 7)
      assert.equal(e.durationMs, 1)
    }
  }
  db.dispose()
})

test('uncertain overwrites, missing helpers and oversized helper bodies never become commands', async () => {
  const db = await createTimeline()
  const a = await db.analyze(
    bytes(
      context(),
      execRow('set', "store('fn','cmd=>tools.exec_command({cmd})')"),
      execRow('conditional', "if(unknown)store('fn','cmd=>tools.fake()')"),
      execRow('unresolved', "eval(load('fn'))('never')"),
      execRow('big', `store("fn", "${' '.repeat(17000)}()=>tools.fake()")`),
      execRow('limited', "eval(load('fn'))()"),
      execRow('print', 'text(2+3)'),
      step(10)
    )
  )
  assert.equal(a.opaqueExecs, 3)
  assert.equal(
    a.executions.some((e) => e.names.some((n) => n !== 'exec')),
    false
  )
  db.dispose()
})

test('a bare number requires explicit, exclusive printing of the command session ID', async () => {
  const db = await createTimeline()
  for (const field of ['output', 'session_id']) {
    const a = await db.analyze(
      bytes(
        context(),
        execRow('run', `const r = await tools.exec_command({cmd:'git status'}); text(r.${field})`),
        result(2, 'run', 'Script completed\n321'),
        call(3, 'more', 'write_stdin', '{"session_id":321}'),
        step(5)
      )
    )
    assert.equal(a.unlinkedContinuations, field === 'output' ? 1 : 0)
  }
  db.dispose()
})

test('the helper cache retains recent reads and accepts writes at capacity', async () => {
  const db = await createTimeline()
  const a = await db.analyze(
    bytes(
      context(),
      ...Array.from({ length: 128 }, (_, i) =>
        execRow('s' + i, "store('" + i + "','()=>tools.read" + i + "()')")
      ),
      execRow('touch', "load('0')"),
      execRow('new', "store('fn','()=>tools.latest()')"),
      execRow('hit', "eval(load('0'))()"),
      execRow('miss', "eval(load('1'))()"),
      execRow('fresh', "eval(load('fn'))()"),
      step(10)
    )
  )
  assert.deepEqual(
    a.executions.slice(-3).map((e) => e.names[0]),
    ['read0', 'exec', 'latest']
  )
  assert.equal(a.opaqueExecs, 1)
  db.dispose()
})

test('data-only discovery excludes unknown callbacks and holes outside strings', async () => {
  const db = await createTimeline()
  const scan = (...scripts) =>
    db.analyze(bytes(context(), ...scripts.map((input, i) => execRow('x' + i, input)), step(10)))
  const a = await scan(
    'text(ALL_TOOLS.filter(t=>/git/.test(t.name)).map(t=>t.name))',
    'await Promise.all([...[1,2]].map(n=>tools.read({n})))'
  )
  assert.equal(a.opaqueExecs, 0)
  assert.deepEqual(a.executions.at(-1).names, ['read', 'read'])
  for (const input of ['()=>tools.${name}()', "()=>tools['${name}']()", '()=>/*${unknown}*/tools.fake()']) {
    const b = await scan("store('fn', `" + input + '`)', "eval(load('fn'))()")
    // Both the unknown initializer and the invocation remain unresolved.
    assert.equal(b.opaqueExecs, 2)
    assert.equal(b.partialExecs, 0)
    assert.equal(b.executions.at(-1).names[0], 'exec')
  }
  assert.equal((await scan('ALL_TOOLS.map(t=>tools.fake(t))')).opaqueExecs, 1)
  const uncertain = await scan(
    "store('fn','()=>tools.first()')",
    "load('unknown') && store('fn','()=>tools.second()')",
    "eval(load('fn'))()"
  )
  assert.equal(uncertain.executions.at(-1).names[0], 'exec')
  db.dispose()
})

// Keep tiny local fixtures pending until the helper actually reads its inputs.
function holdResident(file) {
  const ready = Promise.withResolvers()
  file.stream = () =>
    new ReadableStream({
      async start(controller) {
        await ready.promise
        controller.enqueue(new Uint8Array(await file.arrayBuffer()))
        controller.close()
      }
    })
  return ready.resolve
}

test('batch files keep input order, coverage, compression, cached entries and custom policies', async () => {
  const raw = bytes(context(), execRow('cmd', 'tools.exec_command({cmd:"pwd"})'), step(10))
  const sources = [
    { sourceId: 'gz', input: new File([gzipSync(raw)], 'a.jsonl.gz') },
    { sourceId: 'raw', input: new Blob([raw]) },
    { sourceId: 'zst', input: new Blob([zstdCompressSync(raw)]), compression: 'zstd' }
  ]
  const options = { day: utc, project: () => 'local', decodeExec: false }
  const serial = await createTimeline(options)
  const reference = await serial.importFiles(sources, { concurrency: 1 })
  const db = await createTimeline(options)
  const entries = new Map(),
    progress = new Set()
  const release = holdResident(sources[1].input)
  const actual = await db.importFiles(sources, {
    concurrency: 2,
    signal: AbortSignal.timeout(5000),
    onProgress(index, n) {
      if (n === raw.length) progress.add(index)
    },
    onFile(index, entry, report) {
      assert.throws(() => db.clear(), { code: 'ENGINE_BUSY' })
      assert.ok(db.query().sourceIds.includes(entry.id))
      assert.equal(entry.id, sources[index].sourceId)
      assert.equal(report.opaqueExecs, 1)
      assert.equal(report.lineCount, 3)
      assert.equal(report.sizeBytes, sources[index].input.size)
      assert.equal(report.stepCount, 1)
      entries.set(entry.id, entry)
      if (entries.size === 2) release()
    }
  })
  assert.equal([...entries.keys()].at(-1), 'raw')
  assert.deepEqual(progress, new Set([0, 1, 2]))
  assert.equal(entries.size, 3)
  assert.deepEqual(actual, reference)
  assert.deepEqual(db.query(), serial.query())
  db.clear()
  for (const file of entries.values()) db.put(file)
  assert.deepEqual(db.query(), serial.query())
  db.dispose()
  serial.dispose()
})

test('batch files isolate bad revisions, check caps and reject duplicate keys before mutation', async () => {
  const db = await createTimeline()
  const input = new Blob([bytes(context(), step(1))])
  const a = { sourceId: 'a', input }
  const b = { sourceId: 'b', input }
  await assert.rejects(db.importFiles([a, b, a]), { code: 'RESOURCE_LIMIT' })
  assert.deepEqual(db.query().sourceIds, [])
  await db.importFiles([a])
  const reports = await db.importFiles([b, { ...a, input: new Blob(['!']) }], { concurrency: 2 })
  assert.equal(reports[0].stepCount, 1)
  assert.equal(reports[1].error.code, 'NO_CODEX_RECORDS')
  const limited = await db.importFiles([a, b], { concurrency: 2, maxDecodedBytes: input.size - 1 })
  assert.deepEqual(
    limited.map((r) => r.error.code),
    ['RESOURCE_LIMIT', 'RESOURCE_LIMIT']
  )
  assert.equal(db.query().total.total, 200)
  db.dispose()
})

test('cancellation releases both readers, does not publish a late result and allows reuse', async () => {
  const db = await createTimeline()
  const sources = ['a', 'b', 'c'].map((sourceId) => ({
    sourceId,
    input: new Blob([bytes(context(), step(10))])
  }))
  const abort = new AbortController()
  await assert.rejects(
    db.importFiles(sources, { concurrency: 2, signal: abort.signal, onProgress: () => abort.abort() }),
    { code: 'ABORTED' }
  )
  assert.deepEqual(db.query().sourceIds, [])
  await assert.rejects(
    db.importFiles(sources, {
      concurrency: 2,
      onProgress() {
        throw Error('progress failed')
      }
    }),
    { code: 'INPUT_READ' }
  )
  assert.deepEqual(db.query().sourceIds, [])
  await assert.rejects(
    db.importFiles(sources, {
      concurrency: 2,
      onFile: () => {
        throw Error('stop')
      }
    }),
    { code: 'INPUT_READ' }
  )
  assert.equal(db.query().sourceIds.length, 1)
  db.clear()
  const result = await db.importFiles([sources[0]])
  assert.equal(result.length, 1)
  assert.deepEqual(db.query().sourceIds, ['a'])
  const pending = db.importFiles(sources, { concurrency: 2 })
  db.dispose()
  await assert.rejects(pending, { code: 'ABORTED' })
})

function restoreWorkerAfterTest(t, db) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor)
    else delete globalThis.Worker
    db.dispose()
  })
}

test('batch files keep custom decoders local and recover from an unavailable worker', async (t) => {
  const input = new Blob([bytes(context(), execRow('a', 'unresolved()'), step(1))])
  const sources = ['a', 'b', 'c'].map((sourceId) => ({ sourceId, input }))
  let count = 0
  const db = await createTimeline({
    decodeExec: () => {
      count++
      return [{ name: 'read_file' }]
    }
  })
  await db.importFiles(sources, { concurrency: 2 })
  assert.equal(count, 3)
  db.dispose()
  const fallback = await createTimeline()
  restoreWorkerAfterTest(t, fallback)
  globalThis.Worker = class {
    constructor() {
      throw Error('blocked')
    }
  }
  const reports = await fallback.importFiles(sources, { concurrency: 2 })
  assert.deepEqual(
    reports.map((r) => r.opaqueExecs),
    [1, 1, 1]
  )
  let attempts = 0,
    terminated = 0
  globalThis.Worker = class {
    postMessage(message) {
      if ('wasm' in message) this.onmessage({ data: 'ready' })
      else {
        attempts++
        throw new DOMException('blocked', 'DataCloneError')
      }
    }
    terminate() {
      terminated++
    }
  }
  const commits = []
  const onFile = (index) => commits.push(index)
  await fallback.importFiles(sources, { onFile })
  assert.equal(attempts, 0)
  commits.length = 0
  const retried = await fallback.importFiles(sources, { concurrency: 2, onFile })
  assert.deepEqual(retried, reports)
  assert.deepEqual(commits.sort(), [0, 1, 2])
  assert.equal(attempts, 1)
  assert.equal(terminated, 1)
})

test('the resident drains a batch without waiting for an unresponsive helper', async (t) => {
  const db = await createTimeline()
  const input = new Blob([bytes(context(), step(1))])
  const sources = ['a', 'b'].map((sourceId) => ({ sourceId, input }))
  const calls = []
  restoreWorkerAfterTest(t, db)
  globalThis.Worker = class {
    postMessage() {
      calls.push('opening')
    }
    terminate() {
      calls.push('stopped')
    }
  }
  const results = await db.importFiles(sources, {
    concurrency: 2,
    signal: AbortSignal.timeout(2000),
    onFile(index) {
      calls.push(index)
    }
  })
  assert.deepEqual(calls, ['opening', 0, 1, 'stopped'])
  assert.deepEqual(
    results.map((r) => r.sourceId),
    ['a', 'b']
  )
  calls.length = 0
  const abort = new AbortController()
  await assert.rejects(
    db.importFiles(sources, {
      concurrency: 2,
      signal: abort.signal,
      onProgress() {
        abort.abort()
      }
    }),
    { code: 'ABORTED' }
  )
  assert.deepEqual(calls, ['opening', 'stopped'])
  assert.deepEqual(db.query().sourceIds, ['a', 'b'])
})

test('a remote callback failure releases a stalled local read before the batch rejects', async (t) => {
  const db = await createTimeline()
  const input = new Blob([bytes(context(), step(1))])
  const page = timelineSnapshot('b', await db.analyze(input))
  let cancelled = false,
    stopped = 0,
    worker
  const stream = new ReadableStream({
    cancel() {
      cancelled = true
    }
  })
  const stalled = input.slice()
  stalled.stream = () => stream
  restoreWorkerAfterTest(t, db)
  globalThis.Worker = class {
    postMessage(message) {
      worker = this
      this.onmessage({ data: 'wasm' in message ? 'ready' : page })
    }
    terminate() {
      stopped++
    }
  }
  let locked
  await assert.rejects(
    db.importFiles(
      [
        { sourceId: 'a', input: stalled },
        { sourceId: 'b', input }
      ],
      {
        concurrency: 2,
        onFile() {
          locked = stream.locked
          throw Error('stop')
        }
      }
    ),
    { code: 'INPUT_READ' }
  )
  assert.equal(locked, true)
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
  assert.equal(stopped, 1)
  assert.deepEqual(db.query().sourceIds, ['b'])
  db.clear()
  worker.onmessage({ data: page })
  await db.importFiles([{ sourceId: 'a', input }])
  assert.deepEqual(db.query().sourceIds, ['a'])
})

test('disk-backed Node Blob slices are read in the originating isolate', async () => {
  const { openAsBlob } = await import('node:fs')
  const file = await openAsBlob(new URL('./fixtures/usage.jsonl', import.meta.url))
  const db = await createTimeline()
  const sources = [file, file.slice()].map((input, i) => ({ sourceId: String(i), input }))
  const release = holdResident(file)
  try {
    const reports = await db.importFiles(sources, {
      concurrency: 2,
      signal: AbortSignal.timeout(5000),
      onFile(index) {
        if (index === 1) release()
      }
    })
    assert.deepEqual(
      reports.map((r) => r.stepCount),
      [1, 1]
    )
  } finally {
    db.dispose()
  }
})

test('native step pages keep host dates and provisional snapshots isolated', async () => {
  const db = await createTimeline()
  const live = db.follow('paged')
  try {
    const rows = Array.from({ length: 1800 }, (_, i) => step(i + 1))
    rows[4] = rows[4].replace(stamp(5), 'not-a-date')
    rows[7] = rows[7].replace(stamp(8), '2026-01-01T08:00:00.008+08:00')
    const data = bytes(context(), ...rows)
    const first = await live.append(0, data.subarray(0, data.length - 15))
    assert.equal(first.requests.length, 1799)
    const result = await live.append(live.bytesRead, data.subarray(-15))
    assert.deepEqual(result, await db.analyze(data, { sourceId: 'paged' }))
    assert.equal(result.requests.length, 1800)
    assert.equal(result.requests[4].spanMs, null)
    assert.equal(result.requests[7].spanMs, 1)
    assert.equal(result.requests.at(-1).spanMs, 1)
    assert.equal(result.performance.outputTokens, 36000)
  } finally {
    live.dispose()
    db.dispose()
  }
})

test('projected events keep wrapped timing, ID namespaces and explicit exit precedence', async () => {
  const timeline = await createTimeline()
  try {
    const output = 'Wall time:\r\n0.012\nseconds\nProcess running with session ID 17\nexit_code=0'
    const a = await timeline.analyze(
      bytes(
        context(),
        call(1, 'a'),
        result(40, 'a', output),
        call(45, 'b', 'write_stdin'),
        result(50, 'b', ''),
        step(60)
      )
    )
    assert.equal(a.executions[0].durationMs, 12)
    assert.equal(a.unlinkedContinuations, 1)
    const b = await timeline.analyze(
      bytes(context(), call(1, 'a'), result(40, 'a', { wallTimeSeconds: 0.017, text: output }), step(60))
    )
    assert.equal(b.executions[0].durationMs, 17)
    const c = await timeline.analyze(
      bytes(
        context(),
        call(1, 'a'),
        result(40, 'a', 'not Wall time 1 second\nWall time 1 secondhand'),
        step(60)
      )
    )
    assert.equal(c.executions[0].durationMs, 39)
  } finally {
    timeline.dispose()
  }
})

test('a provisional tool result cannot leave evidence at the next native page boundary', async () => {
  const timeline = await createTimeline()
  const live = timeline.follow('native')
  try {
    const data = bytes(
      context(),
      ...Array.from({ length: 1021 }, (_, i) => event(i, 'agent_message')),
      call(1100, 'cmd'),
      result(1200, 'cmd', 'Process running with session ID 456')
    )
    const first = await live.append(0, data)
    assert.equal(first.executions[0].sourceRefs.length, 2)
    const suffix = bytes('invalid', call(1300, 'again', 'write_stdin', '{"session_id":456}'), step(1500))
    const next = await live.append(live.bytesRead, suffix)
    assert.deepEqual(next, await timeline.analyze(Buffer.concat([data, suffix]), { sourceId: 'native' }))
    assert.equal(next.unlinkedContinuations, 1)
    assert.equal(next.executions[0].sourceRefs.length, 1)
    const end = bytes('', event(1700, 'task_complete', { turn_id: 'one' }))
    const final = await live.append(live.bytesRead, end)
    assert.deepEqual(
      final,
      await timeline.analyze(Buffer.concat([data, suffix, end]), { sourceId: 'native' })
    )
  } finally {
    live.dispose()
    timeline.dispose()
  }
})

test('custom exec policy retains the full source and can override a literal call', async () => {
  const source = "text(await tools.exec_command({cmd:'ignored'}))"
  let received
  const db = await createTimeline({
    decodeExec: (text, id) => {
      received = { text, id }
      return [{ name: 'lookup' }]
    }
  })
  try {
    const a = await db.analyze(bytes(context(), execRow('outer', source), result(5, 'outer', 'ok'), step(6)))
    assert.deepEqual(received, { text: source, id: 'outer' })
    assert.deepEqual(a.executions[0].names, ['lookup'])
  } finally {
    db.dispose()
  }
})

test('native literal calls preserve handle namespaces and match custom decoding', async () => {
  const nested = (t, id, input) => item(t, 'custom_tool_call', { call_id: id, name: 'exec', input })
  const raw = bytes(
    context(),
    nested(1, 'a', 'let r = await tools.exec_command({cmd:"git status"}); text(r.output)'),
    result(2, 'a', { session_id: 'pty:9' }),
    nested(3, 'b', 'text((await tools.write_stdin({sessionId:"pty:9"})).output)'),
    result(4, 'b', { exit_code: 0 }),
    step(5)
  )
  const { decodeExecSource } = await import('../dist/audit/index.js')
  const native = await createTimeline(),
    custom = await createTimeline({ decodeExec: (source, id) => decodeExecSource(source, id).calls })
  try {
    const a = await native.analyze(raw)
    assert.equal(a.execCount, 2)
    assert.equal(a.executions.length, 1)
    assert.equal(a.unlinkedContinuations, 0)
    assert.deepEqual(a, await custom.analyze(raw))
  } finally {
    native.dispose()
    custom.dispose()
  }
})

test('sparse step timestamps preserve offsets, host-local dates and unknown times across pages', async () => {
  const db = await createTimeline()
  const stamps = [
    '2026-02-28T23:00:00.000012Z',
    '2026-02-28T17:00:00.123-06:00',
    '2026-03-01T07:00:01.5+08:00',
    '2026-02-28T23:00:02',
    'Sat, 28 Feb 2026 23:00:03 GMT',
    'missing',
    undefined,
    '2026-02-28T23:00:05.000Z'
  ]
  const rows = Array.from({ length: 521 }, (_, i) => {
    const timestamp = stamps[i % stamps.length]
    return [
      { ...JSON.parse(context(0, 't' + i)), timestamp },
      { ...JSON.parse(event(0, 'task_started', { turn_id: 't' + i, started_at: timestamp })), timestamp },
      { ...JSON.parse(step(0, 't' + i)), timestamp },
      { ...JSON.parse(event(0, 'task_complete', { turn_id: 't' + i })), timestamp }
    ]
  }).flat()
  const encoded = (rows) => bytes(...rows.map((r) => JSON.stringify(r)))
  try {
    const actual = await db.analyze(encoded(rows))
    const normalized = rows.map((r) => {
      const t = Date.parse(r.timestamp)
      const canonical = Number.isFinite(t) ? new Date(t).toISOString() : undefined
      return {
        ...r,
        timestamp: canonical,
        payload: { ...r.payload, started_at: r.payload.started_at && canonical }
      }
    })
    const expected = await db.analyze(encoded(normalized))
    assert.equal(actual.requests.length, 521)
    assert.deepEqual(actual.requests, expected.requests)
    assert.deepEqual(actual.turns, expected.turns)
    assert.equal(actual.turns.find((t) => t.id === 't1').start, Date.parse(stamps[1]))
    assert.equal(actual.turns.find((t) => t.id === 't3').start, Date.parse(stamps[3]))
  } finally {
    db.dispose()
  }
})

test('a provisional printed ID does not consume the matching script before the line commits', async () => {
  const db = await createTimeline()
  const live = db.follow('stream')
  try {
    const first = bytes(
      context(),
      execRow('run', "const r = await tools.exec_command({cmd:'sample'}); text(r.session_id)"),
      result(2, 'run', 'Script completed\n321')
    )
    await live.append(0, first)
    await live.append(live.bytesRead, Buffer.alloc(0))
    const suffix = bytes('', call(3, 'more', 'write_stdin', '{"session_id":321}'), step(5))
    const final = await live.append(live.bytesRead, suffix)
    assert.deepEqual(final, await db.analyze(Buffer.concat([first, suffix]), { sourceId: 'stream' }))
    assert.equal(final.unlinkedContinuations, 0)
  } finally {
    live.dispose()
    db.dispose()
  }
})

test('flat snapshots retain grouping callback order, clamp visible output and reject malformed filters', async () => {
  const seen = []
  const db = await createTimeline({
    project(cwd) {
      seen.push(['project', cwd])
      return cwd?.toLowerCase() ?? 'unknown'
    },
    day(timestamp) {
      seen.push(['day', timestamp])
      return timestamp.slice(0, 10)
    }
  })
  try {
    const file = timelineFile('custom', await db.analyze(bytes(context(), step(10))))
    file.cwd = 'Base'
    file.samples[0].cwd = 'Sample'
    file.samples[0].visibleOutput = 900
    file.samples[0].reasoningOutput = 21
    file.turns[0].cwd = undefined
    file.turns[0].startedAt = undefined
    file.turns[0].endedAt = stamp(30)
    db.put(file)
    assert.deepEqual(seen, [
      ['project', 'Base'],
      ['project', undefined],
      ['project', 'Sample'],
      ['day', stamp(10)],
      ['project', 'Base'],
      ['day', stamp(30)],
      ['day', stamp(0)],
      ['day', stamp(10)]
    ])
    assert.equal(db.query().total.visibleOutput, 0)
    assert.equal(db.query({ project: 'sample' }).activity.requestCount, 1)
    assert.equal(db.query({ project: 'base' }).performance.turnCount, 1)
    for (const date of ['2024-02-30', '1900-02-29', '2026-01-01T00:00:00Z', null, NaN, true]) {
      assert.throws(() => db.storageRanking({ dateTo: date }), { code: 'RESOURCE_LIMIT' })
      assert.throws(() => db.query({ dateFrom: date }), { code: 'RESOURCE_LIMIT' })
    }
    assert.deepEqual(db.query({ dateFrom: '2000-02-29' }).sourceIds, ['custom'])
  } finally {
    db.dispose()
  }
})

test('older reader protocol shares activity, sparse dates and provisional replay with the current SDK', async () => {
  const { readFileSync } = await import('node:fs')
  // Hide the opt-in export without keeping a second binary in the repo.
  const wasm = readFileSync(new URL('../dist/session.wasm', import.meta.url))
  const index = wasm.indexOf('configure_activity_v2')
  assert.ok(index >= 0)
  wasm.write('configure_activity_v0', index)
  assert.ok(
    !WebAssembly.Module.exports(new WebAssembly.Module(wasm)).some((e) => e.name === 'configure_activity_v2')
  )
  const original = await createTimeline()
  const adapter = await createTimeline({ wasm })
  const tail = adapter.follow('s')
  const time = 'Thu, 01 Jan 2026 00:00:01 GMT'
  const raw = bytes(
    context(),
    execRow('a', 'const cmd = "echo" + " check"; text(await tools.exec_command({cmd}))'),
    result(3, 'a', { session_id: 123 }),
    call(4, 'b', 'write_stdin', '{"session_id":123}'),
    ...Array.from({ length: 300 }, (_, i) => step(i + 5).replace(stamp(i + 5), time)),
    execRow('c', 'text(await tools.read_file({path:"x"}))')
  )
  try {
    assert.deepEqual(await tail.append(0, raw), await original.analyze(raw, { sourceId: 's' }))
    const suffix = bytes('bad', step(1400))
    const all = Buffer.concat([raw, suffix])
    const final = await original.analyze(all, { sourceId: 's' })
    assert.deepEqual(await tail.append(raw.length, suffix), final)
    assert.deepEqual(await adapter.analyze(all, { sourceId: 's' }), final)
    original.put(timelineFile('s', final))
    assert.deepEqual(adapter.query(), original.query())
  } finally {
    tail.dispose()
    adapter.dispose()
    original.dispose()
  }
})

test('incomplete activity readers fail before any token step can silently disappear', async () => {
  const { readFileSync } = await import('node:fs')
  for (const name of ['begin_activity_v1', 'next_activity_steps_v1', 'exec_v1']) {
    const wasm = readFileSync(new URL('../dist/session.wasm', import.meta.url))
    const start = wasm.indexOf(name)
    assert.ok(start >= 0)
    wasm.write(name.slice(0, -1) + '0', start)
    await assert.rejects(createTimeline({ wasm }), { code: 'WASM_INIT' })
  }
})

test('custom decoder IDs stay conservative without serializing cyclic inputs', async () => {
  for (const [name, input, target] of [
    ['write_stdin', { session_id: 7 }, 2],
    ['write_stdin', { sessionId: '8' }, 4],
    ['wait', { cellId: 'one', session_id: 8 }, 2],
    ['write_stdin', { sessionId: 8, cell_id: 'one' }, 4],
    ['write_stdin', { session_id: 7, sessionId: 8 }, undefined],
    ['write_stdin', { session_id: false }, undefined],
    ['write_stdin', { session_id: 9007199254740992 }, undefined]
  ]) {
    input.cycle = input
    const db = await createTimeline({ decodeExec: () => [{ name, input }] })
    try {
      const analysis = await db.analyze(
        bytes(
          context(),
          call(1, 'one'),
          result(2, 'one', { session_id: 7, cell_id: 'one' }),
          call(3, 'two'),
          result(4, 'two', { sessionId: 8 }),
          execRow('poll', 'custom'),
          step(6)
        )
      )
      assert.equal(analysis.unlinkedContinuations, target ? 0 : 1)
      const owners = analysis.executions.filter((e) => e.sourceRefs.some((ref) => ref.line === 6))
      assert.deepEqual(
        owners.map((e) => e.sourceRefs[0].line),
        target ? [target] : []
      )
    } finally {
      db.dispose()
    }
  }
})

test('unreachable stores and local names cannot erase a saved helper in the next record', async () => {
  const db = await createTimeline()
  const init = execRow('save', "store('job','()=>tools.demo()')")
  const read = execRow('use', "eval(load('job'))()")
  try {
    for (const script of [
      "if(false)store('job',99)",
      "true||store('job',99)",
      "false?store('job',99):0",
      "const store=()=>{};store('job',99)",
      "for(const x of [])store('job',99)",
      "const f=()=>{if(true)return;store('job',99)};f()"
    ]) {
      const a = await db.analyze(bytes(context(), init, execRow('skip', script), read, step(5)))
      assert.deepEqual(a.executions.at(-1).names, ['demo'], script)
    }
    const b = await db.analyze(
      bytes(context(), init, execRow('possible', "if(ext)store('job',99)"), read, step(5))
    )
    assert.deepEqual(b.executions.at(-1).names, ['exec'])
  } finally {
    db.dispose()
  }
})

test('host ID projection matches Rust on both current and pre-projection activity modules', async () => {
  const { readFileSync } = await import('node:fs')
  const old = readFileSync(new URL('../dist/session.wasm', import.meta.url))
  const pos = old.indexOf('custom_patch_v1')
  assert.ok(pos >= 0)
  old.write('custom_patch_v0', pos)
  for (const wasm of [undefined, old]) {
    let input
    const policy = await createTimeline({ wasm, decodeExec: () => [{ name: 'host__write_stdin', input }] })
    try {
      const data = bytes(
        context(),
        call(1, 'one'),
        result(2, 'one', { session_id: 7 }),
        execRow('poll', 'custom'),
        step(5)
      )
      const cycle = {}
      cycle.session_id = cycle
      for (const [value, expected] of [
        [undefined, 0],
        [{}, 0],
        ['{}', 0],
        ['{"sessionId":"7"}', 0],
        [{ session_id: 7, sessionId: '7' }, 0],
        [{ session_id: null, sessionId: 7 }, 0],
        [{ session_id: 7, cellId: '7' }, 0],
        [cycle, 1],
        [{ session_id: 7n }, 1],
        [{ session_id: Infinity, sessionId: 7 }, 1],
        [{ session_id: () => 7 }, 1],
        [{ session_id: Symbol('invalid') }, 1],
        [{ session_id: null }, 1],
        ['{"session_id":false}', 1],
        ['bad', 1],
        [null, 1],
        [[7], 1]
      ]) {
        input = value
        assert.equal((await policy.analyze(data)).unlinkedContinuations, expected)
      }
    } finally {
      policy.dispose()
    }
  }
})

test('compact imports match the public projection including absent values and large paged turns', async () => {
  const input = bytes(
    row(0, 'session_meta', { id: 's', parent_session_id: 'p', cwd: '/', model: 'meta' }),
    '!',
    ...Array.from({ length: 530 }, (_, i) => {
      const id = 'turn-' + i
      const at = 10 * i
      return [
        context(at, id, 'm' + (i % 3)),
        event(at + 1, 'user_message', { turn_id: id }),
        step(at + 2, id, 'm' + (i % 3)).replace(
          stamp(at + 2),
          i % 3 === 0 ? '2026-01-01 00:00:01' : stamp(at + 2)
        ),
        event(at + 3, 'agent_message', { turn_id: id, message: 'response' }),
        event(at + 5, 'task_complete', { turn_id: id })
      ]
    }).flat(),
    row(6010, 'token_usage_record', { turn_id: 'new', model: 'response-only', usage: { total_tokens: 3 } })
  )
  const sources = [
    { sourceId: 'plain', input: new Blob([input]) },
    { sourceId: 'gz', input: new File([gzipSync(input)], 'a.jsonl.gz') },
    { sourceId: 'none', input: new Blob(['{"type":"session_meta","payload":{}}']) }
  ]
  for (const decodeExec of [false, () => []]) {
    const db = await createTimeline({ decodeExec })
    try {
      const expected = []
      for (const source of sources)
        expected.push(
          timelineSnapshot(source.sourceId, await db.analyze(source.input, { maxDiagnostics: 0 }))
        )
      const seen = []
      const reports = await db.importFiles(sources, {
        concurrency: 2,
        maxDiagnostics: 0,
        onFile(i, entry, report) {
          seen[i] = { entry, report }
        }
      })
      assert.deepEqual(
        reports,
        expected.map((e) => e.report)
      )
      assert.deepEqual(seen, expected)
      assert.equal(JSON.stringify(seen), JSON.stringify(expected))
      const { entry, report } = seen[0]
      assert.equal(report.warningCount, 1)
      assert.equal(report.parentId, 'p')
      assert.equal(entry.samples.length, 531)
      assert.ok(entry.turns.length >= 530)
      assert.deepEqual(entry.models, ['m0', 'm1', 'm2'])
      const full = db.query()
      db.clear()
      for (const { entry } of expected) db.put(entry)
      assert.deepEqual(db.query(), full)
      const [override] = await db.import([{ ...sources[0], sizeBytes: 71 }])
      assert.equal(override.sizeBytes, 71)
      assert.equal(override.recordCount, report.recordCount)
      assert.equal(override.stepCount, report.stepCount)
      assert.equal('lineCount' in override, false)
      assert.equal('sessionId' in override, false)
      assert.equal(
        db.storageRanking({ order: 'smallest', limit: 3 }).find((r) => r.sourceId === 'plain').sizeBytes,
        71
      )
    } finally {
      db.dispose()
    }
  }
})

test('snapshot import validates a bad step total before replacing prior evidence', async () => {
  const db = await createTimeline()
  try {
    await db.import([{ sourceId: 's', input: bytes(context(), step(0)) }])
    const before = db.query()
    const entry = timelineFile('s', await db.analyze(bytes(context(), step(0))))
    entry.samples = [{ ...entry.samples[0], total: Number.MAX_SAFE_INTEGER }, entry.samples[0]]
    assert.throws(() => db.put(entry), { code: 'UNSAFE_INTEGER' })
    assert.deepEqual(db.query(), before)
  } finally {
    db.dispose()
  }
})
