import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import {
  createEngine,
  createSessionDatabase,
  createTimeline,
  decodeInput,
  indexedRecords,
  SessionError
} from '../dist/index.js'

const file = await readFile('tests/fixtures/usage.jsonl')
const cases = JSON.parse(await readFile('tests/fixtures/reader.json', 'utf8'))
const utf8 = (text) => new TextEncoder().encode(text)
const bytes = await readFile('dist/session.wasm')

async function* split(data, width) {
  for (let i = 0; i < data.length; i += width) yield data.subarray(i, i + width)
}

test('A01-A05 index, blank lines, split BOM and byte offsets', async () => {
  const engine = await createEngine()
  for (const item of cases) {
    for (const width of [1, 5, 29, 1024]) {
      const records = []
      for await (const batch of engine.scan(split(utf8(item.text), width), { sourceId: item.case })) {
        assert.equal(batch.sourceId, item.case)
        for (const row of batch.records) {
          assert.equal(row.sequence, records.length + 1)
          if (!row.type) assert.equal(row.diagnostic, 'JSONL_LINE_INVALID')
          records.push([row.line, row.byteStart, row.byteEnd, row.lineEnd, row.type])
        }
      }
      assert.deepEqual(records, item.records)
    }
  }
  await assert.rejects(engine.summarize(utf8(cases[0].text)), { code: 'NO_CODEX_RECORDS' })
  const broken = await engine.summarize(utf8(cases[3].text))
  assert.equal(broken.invalidRecords, 1)
  assert.equal(broken.tokenUsage.total, null)
})

test('A06 consistent summaries, input types and custom loaders', async () => {
  const engine = await createEngine()
  const fixture = await engine.summarize(file, { sourceId: 'one' })
  assert.equal(fixture.sourceId, 'one')
  assert.equal(fixture.tokenUsage.steps.length, 1)
  assert.equal(fixture.tokenUsage.steps[0].usage.freshInput, 100)
  assert.equal(fixture.tokenUsage.steps[0].usage.visibleOutput, 20)
  assert.equal(fixture.tokenUsage.total.total, 150)
  assert.equal(fixture.tokenUsage.steps[0].responseRef.line, 4)
  assert.equal(fixture.bytesRead, file.length)
  for (const input of [
    new File([file], 'sample'),
    new Blob([file]).stream(),
    split(file, 1),
    split(file, 137)
  ]) {
    const seen = []
    assert.deepEqual(
      await engine.summarize(input, { sourceId: 'one', onProgress: (n) => seen.push(n) }),
      fixture
    )
    assert.equal(seen.at(-1), file.length)
  }
  for (const wasm of [
    bytes,
    await WebAssembly.compile(bytes),
    new URL('../dist/session.wasm', import.meta.url)
  ]) {
    const custom = await createEngine({ wasm })
    assert.deepEqual(await custom.summarize(file, { sourceId: 'one' }), fixture)
    custom.dispose()
  }
  await assert.rejects(createEngine({ wasm: new Uint8Array(32) }), { code: 'WASM_INIT' })
})

test('A12 cancellation and producer failures release state without revealing contents', async () => {
  const engine = await createEngine()
  const ctrl = new AbortController()
  let cancelled = false
  const paused = new ReadableStream({
    cancel() {
      cancelled = true
    }
  })
  const pending = engine.summarize(paused, { signal: ctrl.signal })
  await assert.rejects(engine.summarize(file), { code: 'ENGINE_BUSY' })
  ctrl.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  assert.ok(cancelled)
  assert.equal(paused.locked, false)
  async function* fail() {
    yield file
    throw new Error('secret')
  }
  await assert.rejects(
    engine.summarize(fail()),
    (e) => e instanceof SessionError && e.code === 'INPUT_READ' && !String(e).includes('secret')
  )
  await assert.rejects(engine.summarize(file, { maxSamples: 1 }), { code: 'RESOURCE_LIMIT' })
  const summary = await engine.summarize(new Blob(['!\n!\n', file]), { maxDiagnostics: 1 })
  assert.equal(summary.diagnostics.count, 2)
  assert.equal(summary.diagnostics.samples.length, 1)
  assert.equal(summary.recordCount, 6)
  engine.dispose()
  engine.dispose()
  await assert.rejects(engine.summarize(file), { code: 'DISPOSED' })
})

test('scan stops producer on early return and handles memory growth', async () => {
  const engine = await createEngine()
  let stopped = false
  async function* source() {
    try {
      yield utf8('!\n'.repeat(32768))
      assert.fail('producer must not be pulled after break')
    } finally {
      stopped = true
    }
  }
  for await (const batch of engine.scan(source())) {
    assert.equal(batch.records.length, 32768)
    break
  }
  assert.equal(stopped, true)
  const next = await engine.summarize(file)
  assert.equal(next.diagnostics.count, 0)
})

test('the SDK skips large fields without losing the next record or its position', async () => {
  const engine = await createEngine()
  const prefix = '{"payload":{"replacement_history":[{"image_url":"data:image/png;base64,'
  const media = new Blob([prefix, 'A'.repeat(8 * 1024 ** 2), '"}]},"type":"compacted"}\r\n'])
  const blob = new Blob([media, file])
  const summary = await engine.summarize(blob)
  assert.equal(summary.bytesRead, blob.size)
  assert.equal(summary.recognizedRecords, 5)
  assert.ok(JSON.stringify(summary).length < 4096)
  const records = []
  for await (const batch of engine.scan(blob)) records.push(...batch.records)
  assert.equal(records[1].byteStart, media.size)
  assert.equal(records[4].lineEnd, blob.size)
})

test('separates observed step totals from partial cumulative counters', async () => {
  const engine = await createEngine()
  const usage = (await engine.summarize(file)).tokenUsage
  assert.equal(usage.stepTotals.freshInput, 100)
  assert.equal(usage.stepTotals.visibleOutput, 20)
  assert.equal(usage.stepTotals.total, usage.total.total)
  assert.equal(usage.totalRef.line, 4)
  const inherited = await engine.summarize(
    utf8(
      [
        '{"type":"session_meta","payload":{"source":{"subagent":{"thread_spawn":{}}}}}',
        '{"type":"token_usage_record","payload":{"usage":{"total_tokens":120},"thread_token_usage":{"total_tokens":500}}}'
      ].join('\n')
    )
  )
  assert.equal(inherited.tokenUsage.scope, 'possibly-inherited')
  assert.equal(inherited.tokenUsage.unallocatedTokens, 380)
  assert.equal(inherited.tokenUsage.stepTotals.total, 120)
  assert.equal(inherited.tokenUsage.steps[0].model, null)
})

test('reports counter overflow and invalidates a disposed engine mid-read', async () => {
  const engine = await createEngine()
  const encode = (n) =>
    JSON.stringify({ type: 'token_usage_record', payload: { usage: { total_tokens: n } } })
  await assert.rejects(engine.summarize(utf8(encode(Number.MAX_SAFE_INTEGER) + '\n' + encode(1))), {
    code: 'UNSAFE_INTEGER'
  })
  const pending = engine.summarize(new ReadableStream())
  engine.dispose()
  await assert.rejects(pending, { code: 'ABORTED' })
})

test('explicit abort after a yielded batch stops before reading further', async () => {
  const engine = await createEngine()
  const ctrl = new AbortController()
  const stream = engine.scan(file, { signal: ctrl.signal })
  assert.equal((await stream.next()).value.records.length, 4)
  ctrl.abort()
  await assert.rejects(stream.next(), { code: 'ABORTED' })
  assert.equal((await engine.summarize(file)).recordCount, 4)
})

test('a module with the right export names but wrong kinds fails at initialization', async () => {
  // One memory exported under all five names, no functions.
  const exports = [5]
  for (const name of ['memory', 'begin', 'capacity', 'feed', 'output']) {
    exports.push(name.length, ...utf8(name), 2, 0)
  }
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1, 7, exports.length, ...exports])
  assert.ok(WebAssembly.validate(wasm))
  await assert.rejects(createEngine({ wasm }), { code: 'WASM_INIT' })
})

test('turn model order and warning counts survive sample truncation', async () => {
  const engine = await createEngine()
  const rows = [
    { type: 'session_meta', payload: { model: 'A' } },
    { type: 'token_usage_record', payload: { model: 'B', usage: { total_tokens: 1 } } },
    ...['C', 'A', 'C'].map((model) => ({ type: 'turn_context', payload: { model } })),
    ...[9, 2].map((total_tokens) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens },
          last_token_usage: { total_tokens: 1 }
        }
      }
    }))
  ]
  const input = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n'))
  const s = await engine.summarize(input, { maxDiagnostics: 0 })
  assert.deepEqual(s.meta.models, ['A', 'B', 'C'])
  assert.deepEqual(
    s.meta.turnModelIndices.map((i) => s.meta.models[i]),
    ['C', 'A']
  )
  assert.deepEqual(s.diagnostics, { count: 1, warningCount: 0, samples: [] })
  const damaged = Buffer.concat([input, Buffer.from('\nbroken')])
  const { diagnostics } = await engine.summarize(damaged, { maxDiagnostics: 0 })
  assert.deepEqual(diagnostics, { count: 2, warningCount: 1, samples: [] })
  const full = await engine.summarize(damaged)
  assert.deepEqual(
    full.diagnostics.samples.map((d) => d.severity),
    ['info', 'warning']
  )
  engine.dispose()
})

test('large Blob reads reuse byte buffers, ordinary streams and cancellation remain supported', async () => {
  const engine = await createEngine()
  const data = Buffer.concat([Buffer.alloc(1024 ** 2, 10), file])
  const expected = await engine.summarize(data)
  assert.deepEqual(await engine.summarize(new File([data], 'large.jsonl')), expected)
  const source = new Blob([data])
  let offset = 0,
    reads = 0
  source.stream = () =>
    new ReadableStream({
      type: 'bytes',
      pull(controller) {
        const request = controller.byobRequest
        if (offset === data.length) {
          controller.close()
          request.respond(0)
          return
        }
        const length = Math.min(131071, data.length - offset)
        request.view.set(data.subarray(offset, offset + length))
        offset += length
        reads++
        request.respond(length)
      }
    })
  assert.deepEqual(await engine.summarize(source), expected)
  assert.ok(reads > 1)
  source.stream = () =>
    new ReadableStream({
      start(c) {
        c.enqueue(data)
        c.close()
      }
    })
  assert.deepEqual(await engine.summarize(source), expected)
  const controller = new AbortController()
  let cancelled = false
  source.stream = () =>
    new ReadableStream({
      type: 'bytes',
      pull() {
        controller.abort()
      },
      cancel() {
        cancelled = true
      }
    })
  await assert.rejects(engine.summarize(source, { signal: controller.signal }), { code: 'ABORTED' })
  assert.ok(cancelled)
  engine.dispose()
})

test('physical Blob length mismatches fail before an existing session can be replaced', async () => {
  const engine = await createEngine()
  const db = await createSessionDatabase()
  const timeline = await createTimeline()
  const sourceId = 'same'
  const invalid = { code: 'INPUT_READ' }
  try {
    for (const store of [db, timeline]) await store.import([{ sourceId, input: file }])
    const expected = [db.query(), timeline.query()]
    for (const input of [new Blob([file, 'missing']), new Blob([file.subarray(1)])]) {
      input.stream = () => new Blob([file]).stream()
      await assert.rejects(engine.summarize(input), invalid)
      await assert.rejects(Array.fromAsync(indexedRecords(input)), invalid)
      await assert.rejects(Array.fromAsync(decodeInput(input)), invalid)
      for (const store of [db, timeline])
        await assert.rejects(store.import([{ sourceId, input, sizeBytes: 20 }]), invalid)
      assert.deepEqual([db.query(), timeline.query()], expected)
    }
    for (const [ext, data] of [
      ['gz', gzipSync(file)],
      ['zst', zstdCompressSync(file)]
    ]) {
      const ok = new File([data], 'valid.jsonl.' + ext)
      assert.equal((await engine.summarize(ok)).bytesRead, file.byteLength)
      const short = new File([data, 'missing'], ok.name)
      short.stream = () => ok.stream()
      await assert.rejects(engine.summarize(short), invalid)
    }
  } finally {
    engine.dispose()
    db.dispose()
    timeline.dispose()
  }
})
