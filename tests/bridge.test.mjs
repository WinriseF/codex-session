import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createEngine } from '../dist/index.js'

const module = await WebAssembly.compile(await readFile('dist/session.wasm'))
const encode = (text) => new TextEncoder().encode(text)
const decoder = new TextDecoder()

// Keep the original one-document ABI as an independent serialization oracle.
function original(bytes, index) {
  const api = new WebAssembly.Instance(module).exports
  const ptr = api.begin(index, 100000, 32)
  const rows = []
  for (let pos = 0; pos < bytes.length; pos += api.capacity()) {
    const part = bytes.subarray(pos, pos + api.capacity())
    new Uint8Array(api.memory.buffer, ptr, part.length).set(part)
    const len = api.feed(part.length, Number(pos + part.length === bytes.length))
    assert.ok(len >= 0)
    if (!len) continue
    const value = JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), len)))
    if (!index) return value
    rows.push(...value)
  }
  return rows
}

test('paged summaries preserve order, escaping and all step fields across page boundaries', async () => {
  const engine = await createEngine({ wasm: module })
  const context = { type: 'turn_context', payload: { cwd: '栈🌊'.repeat(1850), turn_id: 't' } }
  const data = encode(
    [
      context,
      ...Array.from({ length: 69 }, (_, i) => ({
        type: 'token_usage_record',
        timestamp: String(i),
        payload: { response_id: String(i), model: 'm"\\', usage: { total_tokens: i + 1 } }
      }))
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  )
  const actual = await engine.summarize(data)
  assert.equal(actual.tokenUsage.steps.length, 69)
  assert.deepEqual(actual, original(data, false))
  engine.dispose()
})

test('binary index matches the JSON ABI for all tags and custom UTF-8 types', async () => {
  const engine = await createEngine({ wasm: module })
  const types = [
    'session_meta',
    'turn_context',
    'event_msg',
    'response_item',
    'token_usage_record',
    'compacted',
    'world_state',
    'rollback',
    '',
    '\ufeff雪🌊',
    'a'.repeat(16384),
    'a'.repeat(16385)
  ]
  const data = encode(
    '\ufeff\n' +
      types.map((type) => JSON.stringify({ type })).join('\r\n') +
      '\n!\n' +
      '['.repeat(129) +
      '\n\n' +
      JSON.stringify({ type: 'last' })
  )
  const expected = original(data, true)
  for (const width of [data.length, 13, 65536]) {
    async function* source() {
      for (let pos = 0; pos < data.length; pos += width) yield data.subarray(pos, pos + width)
    }
    const rows = []
    for await (const b of engine.scan(source())) rows.push(...b.records)
    assert.deepEqual(rows, expected)
  }
})

test('index-only projection still validates selected fields and recovers', async () => {
  const engine = await createEngine()
  const data = encode(
    [
      '{"type":"session_meta","payload":{"id":"\\ud800"}}',
      JSON.stringify({ type: 'event_msg', payload: { model: 'a'.repeat(16385) } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'ok' } })
    ].join('\n')
  )
  const s = await engine.summarize(data)
  const rows = []
  for await (const b of engine.scan(data)) rows.push(...b.records)
  assert.equal(s.invalidRecords, 2)
  assert.deepEqual(
    rows.map((r) => r.diagnostic),
    ['JSONL_LINE_INVALID', 'JSON_FIELD_LIMIT', undefined]
  )
  assert.deepEqual(
    rows.slice(0, 2).map((r) => r.diagnostic),
    s.diagnostics.samples.map((d) => d.code)
  )
})

test('starting a new mode discards unread step pages on the same instance', async () => {
  const api = new WebAssembly.Instance(module).exports
  const bytes = await readFile('tests/fixtures/usage.jsonl')
  for (const start of [() => api.begin_inspect(32), () => api.begin(0, 100, 32)]) {
    const ptr = api.begin_combined(100, 32)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
    assert.ok(api.feed(bytes.length, 1) > 0)
    start()
    assert.equal(api.next_steps(), 0)
  }
})

test('bundled WASM loads share pending compilation, retry failures and isolate overrides', async () => {
  const { moduleLoader } = await import('../dist/wasm.js')
  let attempts = 0
  const load = moduleLoader(
    () => new URL(++attempts === 1 ? '../dist/missing.wasm' : '../dist/zstd.wasm', import.meta.url)
  )
  await assert.rejects(load())
  const [first, second] = await Promise.all([load(), load()])
  assert.equal(first, second)
  assert.equal(await load(module), module)
  assert.equal(await load(), first)
  assert.equal(attempts, 2)
})

test('detail header index skips huge bodies, preserves CRLF and supports late random reads', async () => {
  const { indexedRecords } = await import('../dist/index.js')
  const record = { type: 'response_item', payload: { type: 'message', role: 'user', content: '消息' } }
  const blob = new Blob([
    '\uFEFF',
    JSON.stringify({ type: 'compacted', payload: { pad: 'x'.repeat(2 ** 21) } }),
    '\r\n!\n',
    JSON.stringify(record)
  ])
  const rows = await Array.fromAsync(indexedRecords(blob, { maxRecordBytes: 1024 }))
  assert.deepEqual(
    rows.map((r) => r.type),
    ['compacted', null, 'response_item']
  )
  assert.equal(rows[0].byteStart, 3)
  assert.equal(rows[0].lineEnd - rows[0].byteEnd, 2)
  assert.equal(rows[2].payloadType, 'message')
  assert.equal(rows[2].role, 'user')
  assert.deepEqual(await rows[2].read(), record)
  await assert.rejects(rows[0].read(), { code: 'RESOURCE_LIMIT' })
  await assert.rejects(rows[1].read(), { code: 'INPUT_READ' })
})

test('partial commands and failures cannot leak the previous WASM response', () => {
  const api = new WebAssembly.Instance(module).exports
  const ptr = api.begin(false, 0, 0)
  const send = (text, first, last) => {
    const bytes = encode(text)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
    return api.audit_v1(bytes.length, first, last)
  }
  const size = send('"catalog"', 1, 1)
  assert.ok(size > 0)
  assert.equal(send('"cat', 1, 0), 0)
  assert.ok(send('!', 0, 1) < 0)
  assert.equal(send('"cat', 1, 0), 0)
  assert.equal(send('alog"', 0, 1), size)
})

test('compaction checks every byte class in SIMD lanes, scalar tails and full pages', () => {
  const api = new WebAssembly.Instance(module).exports
  const ptr = api.begin(0, 1, 1)
  const page = new Uint8Array(api.memory.buffer, ptr, api.capacity()).fill(65)
  for (let lane = 0; lane < 31; lane++) {
    for (let byte = 0; byte < 256; byte++) {
      page[lane] = byte
      assert.equal(!!api.media_text_v1(31), /^[a-zA-Z0-9+/=]$/.test(String.fromCharCode(byte)))
    }
    page[lane] = 65
  }
  page[page.length - 1] = 33
  assert.equal(api.media_text_v1(page.length - 1), 1)
  assert.equal(api.media_text_v1(page.length), 0)
  assert.equal(api.media_text_v1(page.length + 1), 0)
})

test('header pages distinguish absent, empty and UTF-8 strings after opaque fields', async () => {
  const { indexedRecords } = await import('../dist/index.js')
  const input = [
    { type: '其他', timestamp: '', payload: { role: '', type: '🌲' } },
    { type: 'event_msg', payload: {} },
    { type: 'response_item', timestamp: '时间', payload: { role: '用户', type: '\uFEFFtext' } }
  ]
  const rows = await Array.fromAsync(
    indexedRecords(new Blob([input.map((v) => JSON.stringify(v)).join('\n')]))
  )
  assert.deepEqual(
    rows.map((r) => [r.type, r.timestamp, r.payloadType, r.role]),
    [
      ['其他', '', '🌲', ''],
      ['event_msg', null, null, null],
      ['response_item', '时间', '\uFEFFtext', '用户']
    ]
  )
})
