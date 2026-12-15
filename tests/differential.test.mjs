import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../dist/index.js'

function random(seed) {
  return (n) => (seed = (seed * 16807) % 2147483647) % n
}
async function* chunks(bytes, max) {
  const next = random(123)
  for (let at = 0; at < bytes.length;) {
    const end = at + 1 + next(max)
    yield bytes.subarray(at, end)
    at = end
  }
}
async function scan(engine, input) {
  const rows = []
  for await (const batch of engine.scan(input)) rows.push(...batch.records)
  return rows
}

test('seeded valid, mutated and truncated records agree with JSON.parse and byte slicing', async () => {
  const engine = await createEngine()
  const next = random(42)
  const values = [true, false, 0, -1.25e-7, null, '🌲汉字\t"\\', '","type":"fake', '\u0000', '']
  const expected = []
  const parts = [Buffer.from('\uFEFF')]
  let offset = parts[0].length
  for (let i = 1; i <= 6000; i++) {
    const value = () => values[next(values.length)]
    const nested = [{ text: value(), n: next(1000) }, [value(), value()], { type: 'skip' }]
    const type = i % 2 ? 'event_msg' : '新🌊'
    const payload = { message: value(), content: nested }
    let text = JSON.stringify(next(2) ? { type, payload } : { payload, type })
    if (i % 3 === 0) text = text.slice(0, next(text.length))
    if (i % 3 === 1) {
      const at = next(text.length)
      text = text.slice(0, at) + '[]{}\\",:t0 '[next(11)] + text.slice(at + 1)
    }
    if (i % 13 === 0) text = text.replace('"type"', '"t\\u0079pe"')
    if (i % 17 === 0) text = '{"type":"first","type":"last"}'
    const data = Buffer.from(text)
    const end = offset + data.length
    const newline = i === 6000 ? '' : next(2) ? '\r\n' : '\n'
    if (data.length) {
      let kind = null
      try {
        const row = JSON.parse(data.toString())
        if (typeof row?.type === 'string') kind = row.type
      } catch {}
      expected.push({
        line: i,
        sequence: expected.length + 1,
        byteStart: offset,
        byteEnd: end,
        lineEnd: end + newline.length,
        type: kind,
        ...(kind === null ? { diagnostic: 'JSONL_LINE_INVALID' } : {})
      })
    }
    parts.push(data, Buffer.from(newline))
    offset = end + newline.length
  }
  const bytes = Buffer.concat(parts)
  for (const source of [bytes, chunks(bytes, 43), chunks(bytes, 100000)]) {
    const rows = await scan(engine, source)
    assert.equal(rows.length, expected.length)
    for (const [i, row] of rows.entries()) assert.deepEqual(row, expected[i], 'row ' + i)
  }
  const summary = await engine.summarize(chunks(bytes, 4096), { maxDiagnostics: 0 })
  assert.equal(summary.invalidRecords, expected.filter((r) => r.diagnostic).length)
  assert.equal(summary.diagnostics.count, summary.invalidRecords)
  assert.deepEqual(summary.diagnostics.samples, [])
  assert.equal(summary.bytesRead, bytes.length)
})

test('UTF-8, escapes and CRLF split at the WASM boundary', async () => {
  const engine = await createEngine()
  for (const tail of ['🌲', '\\uD83C\\uDF32', '\\"', '\\\\']) {
    const prefix = '{"type":"session_meta","payload":{"id":"'
    for (let i = 0; i <= Buffer.byteLength(tail); i++) {
      const line = ' '.repeat(65536 - prefix.length - i) + prefix + tail + '"}}'
      const data = Buffer.from(line + '\r\n{"type":"event_msg"}')
      const s = await engine.summarize(data)
      assert.equal(s.meta.id, JSON.parse(line).payload.id)
      assert.equal(s.recordCount, 2)
      assert.deepEqual(await scan(engine, data), await scan(engine, chunks(data, 123)))
    }
  }
  const data = Buffer.from('{"type":"event_msg"}'.padEnd(65535) + '\r\n{"type":"event_msg"}')
  const rows = await scan(engine, data)
  assert.equal(rows[0].byteEnd, 65535)
  assert.equal(rows[1].byteStart, 65537)
})

test('model, sample and diagnostics budgets reject overflow without residual state', async () => {
  const engine = await createEngine()
  const models = Array.from({ length: 1025 }, (_, model) =>
    JSON.stringify({ type: 'turn_context', payload: { model: String(model) } })
  )
  const ok = Buffer.from(models.slice(0, -1).join('\n'))
  assert.equal((await engine.summarize(ok)).meta.models.length, 1024)
  await assert.rejects(engine.summarize(Buffer.from(models.join('\n'))), { code: 'RESOURCE_LIMIT' })
  for (const options of [
    { maxSamples: 100001 },
    { maxSamples: -1 },
    { maxDiagnostics: 1025 },
    { maxDiagnostics: 0.5 },
    { maxSamples: NaN }
  ])
    await assert.rejects(engine.summarize(ok, options), { code: 'RESOURCE_LIMIT' })
  const s = await engine.summarize(Buffer.from('!\n'.repeat(1025) + '{"type":"event_msg"}'), {
    maxSamples: 0,
    maxDiagnostics: 1024
  })
  assert.equal(s.diagnostics.count, 1025)
  assert.equal(s.diagnostics.samples.length, 1024)
  assert.deepEqual(s.meta.models, [])
})

test('skipped string continuations detect special bytes in every SIMD lane', async () => {
  const engine = await createEngine()
  const start = Buffer.from('{"type":"compacted","skip":"')
  const end = Buffer.from('"}\r\n')
  const cases = [
    [Buffer.from('🌊'), true],
    [Buffer.from('\\"'), true],
    [Buffer.from('\\q'), false],
    [Buffer.from('"'), false],
    [Buffer.of(0), false],
    [Buffer.of(31), false],
    [Buffer.of(127), true],
    [Buffer.of(0xff), false]
  ]
  const expected = []
  let offset = 0
  async function* input() {
    for (let lane = 0; lane < 64; lane++) {
      for (const [value, valid] of cases) {
        const body = Buffer.concat([Buffer.alloc(64 + lane, 65), value, Buffer.alloc(128, 66), end])
        const lineEnd = offset + start.length + body.length
        expected.push([offset, lineEnd - 2, lineEnd, valid ? 'compacted' : null])
        offset = lineEnd
        yield start
        yield body
      }
    }
  }
  const rows = await scan(engine, input())
  assert.deepEqual(
    rows.map((r) => [r.byteStart, r.byteEnd, r.lineEnd, r.type]),
    expected
  )
  engine.dispose()
})

test('skipping cannot cross a newline or bypass pending UTF-8 and escape states', async () => {
  const engine = await createEngine()
  const prefix = Buffer.from('{"type":"compacted","skip":"')
  const run = Buffer.alloc(256, 65)
  async function* input() {
    yield prefix
    yield Buffer.concat([run, Buffer.from('\n{"type":"event_msg"}\n')])
    for (const pending of [Buffer.of(0xe2), Buffer.from('\\'), Buffer.from('\\u12')]) {
      yield Buffer.concat([prefix, pending])
      yield Buffer.concat([Buffer.of(88), run, Buffer.from('"}\n')])
    }
  }
  const rows = await scan(engine, input())
  assert.deepEqual(
    rows.map((r) => r.type),
    [null, 'event_msg', null, null, null]
  )
  assert.equal(rows[1].byteStart, prefix.length + run.length + 1)
  engine.dispose()
})
