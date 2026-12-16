// Exercise the shipped binary directly so memory is observable without
// exposing implementation details in the SDK. No multi-gigabyte allocation.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { createEngine, createSessionDatabase, createSessionTail, inspectTrace } from '../dist/index.js'

const wasm = await WebAssembly.compile(await readFile(new URL('../dist/session.wasm', import.meta.url)))
const mib = 1024 ** 2
const enc = new TextEncoder()
const dec = new TextDecoder()
const header = enc.encode('{"payload":{"replacement_history":[{"image_url":"data:image/png;base64,')
const tail = enc.encode('"}]},"type":"compacted"}\n')
const marker = enc.encode('{"type":"event_msg"}\n')

function measure(size, count, index) {
  const api = new WebAssembly.Instance(wasm).exports
  const ptr = api.begin(Number(index), 1000, 32)
  const pad = new Uint8Array(api.capacity()).fill(65)
  let offset = 0
  let records = 0
  const start = performance.now()
  function write(data, last = false) {
    new Uint8Array(api.memory.buffer, ptr, data.byteLength).set(data)
    offset += data.byteLength
    const length = api.feed(data.byteLength, Number(last))
    if (length < 0) throw Error('unexpected WASM failure')
    if (length) return JSON.parse(dec.decode(new Uint8Array(api.memory.buffer, api.output(), length)))
  }
  function check(output, position, type) {
    if (!index) return
    assert.equal(output.length, 1)
    const row = output[0]
    assert.equal(row.type, type)
    assert.equal(row.byteStart, position)
    assert.equal(row.byteEnd, offset - 1)
    assert.equal(row.lineEnd, offset)
    assert.equal(row.sequence, ++records)
  }
  for (let n = 0; n < count; n++) {
    const pos = offset
    write(header)
    for (let left = size; left > 0; left -= pad.length)
      write(left >= pad.length ? pad : pad.subarray(0, left))
    check(write(tail), pos, 'compacted')
    const at = offset
    check(write(marker), at, 'event_msg')
  }
  const result = write(new Uint8Array(), true)
  if (!index) {
    assert.equal(result.bytesRead, offset)
    assert.equal(result.recognizedRecords, count * 2)
    assert.equal(result.diagnostics.count, 0)
  }
  const memory = api.memory.buffer.byteLength
  assert.ok(memory <= 64 * mib)
  console.log({
    mode: index ? 'index' : 'summary',
    bytes: offset,
    memory,
    ms: Math.round(performance.now() - start)
  })
  return memory
}
const peaks = [1, 16, 64, 200].map((n) => measure(n * mib, 1, false))
assert.ok(Math.max(...peaks) - Math.min(...peaks) < mib)
measure(16 * mib, 321, true)

// Exercise the public iterator, with a single field longer than a u32.
const engine = await createEngine({ wasm })
const pad = new Uint8Array(65536).fill(65)
async function* giantLine() {
  yield header
  for (let i = 0; i < 65536; i++) yield pad
  yield tail
  yield marker
}
const rows = []
let progress = 0
const start = performance.now()
for await (const batch of engine.scan(giantLine(), {
  onProgress(n) {
    assert.ok(n >= progress)
    progress = n
  }
}))
  rows.push(...batch.records)
const next = header.length + 2 ** 32 + tail.length
assert.deepEqual(rows, [
  { line: 1, sequence: 1, type: 'compacted', byteStart: 0, byteEnd: next - 1, lineEnd: next },
  {
    line: 2,
    sequence: 2,
    type: 'event_msg',
    byteStart: next,
    byteEnd: next + marker.length - 1,
    lineEnd: next + marker.length
  }
])
assert.equal(progress, next + marker.length)
console.log({ mode: 'SDK single field', bytes: progress, ms: Math.round(performance.now() - start) })

// Take a provisional snapshot inside a skipped string past 4 GiB, then
// finish the same record. No prefix replay or stale invalid-line count.
const live = await createSessionTail({ wasm })
async function* unfinished() {
  yield marker
  yield header
  for (let i = 0; i < 65536; i++) yield pad
}
const partial = await live.append(0, unfinished())
assert.equal(partial.invalidRecords, 1)
assert.equal(live.bytesRead, marker.length + header.length + 2 ** 32)
const complete = await live.append(live.bytesRead, tail)
assert.equal(complete.invalidRecords, 0)
assert.equal(complete.diagnostics.count, 0)
assert.equal(complete.recognizedRecords, 2)
assert.equal(complete.bytesRead, next + marker.length)
live.dispose()

const step = '{"type":"token_usage_record","payload":{"usage":{"total_tokens":1}}}\n'
const block = enc.encode(step.repeat(1000))
async function* dense(extra) {
  for (let i = 0; i < 100; i++) yield block
  if (extra) yield enc.encode(step)
}
await assert.rejects(engine.summarize(dense(true)), { code: 'RESOURCE_LIMIT' })
// Observe one task without making the engine expose its internal memory.
const Instance = WebAssembly.Instance
let memory
WebAssembly.Instance = class extends Instance {
  constructor(...args) {
    super(...args)
    memory = this.exports.memory
  }
}
let summary
try {
  summary = await engine.summarize(dense(false))
} finally {
  WebAssembly.Instance = Instance
}
assert.ok(memory.buffer.byteLength <= 64 * mib, '100k short steps exceeded the WASM budget')
console.log({ mode: 'SDK 100k steps', memory: memory.buffer.byteLength })
assert.equal(summary.tokenUsage.steps.length, 100000)
assert.equal(summary.tokenUsage.total.total, 100000)
assert.equal(summary.tokenUsage.steps.at(-1).sourceRef.lineEnd, 100 * block.length)
console.log('SDK accepted 100000 samples and rejected 100001')
engine.dispose()

// A resident file can be larger than the entire wasm32 address space.
let residentMemory
WebAssembly.Instance = class extends Instance {
  constructor(...args) {
    super(...args)
    residentMemory = this.exports.memory
  }
}
try {
  const db = await createSessionDatabase({ wasm })
  await db.import([{ sourceId: 'giant', input: giantLine() }])
  const expected = next + marker.length
  assert.equal(db.query({ minBytes: 2 ** 32 }).storage.totalBytes, expected)
  assert.equal(db.storageRanking()[0].sizeBytes, expected)
  assert.equal(db.sessionDetail('giant').summary.recordCount, 2)
  assert.ok(residentMemory.buffer.byteLength <= 64 * mib)
  console.log({ mode: 'resident database', bytes: expected, memory: residentMemory.buffer.byteLength })
  db.dispose()
} finally {
  WebAssembly.Instance = Instance
}

const trace = await inspectTrace(giantLine(), { wasm, query: 'absent' })
assert.equal(trace.bytesRead, next + marker.length)
assert.equal(trace.recordCount, 2)
assert.equal(trace.truncatedRecords, 0)
assert.equal(trace.matchingMessages, 0)
