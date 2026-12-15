// Exercise the shipped binary directly so memory is observable without
// exposing implementation details in the SDK. No multi-gigabyte allocation.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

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
