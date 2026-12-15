// Attribute costs on identical 64 KiB chunks, independently of disk, browser
// scheduling and decompression. Timings include clock and view creation costs.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { block } from './benchmark.mjs'

const module = await WebAssembly.compile(await readFile(new URL('../dist/session.wasm', import.meta.url)))
const encode = (text) => new TextEncoder().encode(text)
const decoder = new TextDecoder()

function measure(chunks) {
  const api = new WebAssembly.Instance(module).exports
  const ptr = api.begin_v2(0, 100000, 32)
  const stats = { copyMs: 0, feedMs: 0, finishMs: 0, decodeMs: 0 }
  let bytes = 0
  for (const part of chunks) {
    const start = performance.now()
    new Uint8Array(api.memory.buffer, ptr, part.length).set(part)
    const copied = performance.now()
    const length = api.feed(part.length, 0)
    const done = performance.now()
    assert.equal(length, 0)
    bytes += part.length
    stats.copyMs += copied - start
    stats.feedMs += done - copied
  }
  function page(fn) {
    const start = performance.now()
    const size = fn()
    const ready = performance.now()
    stats.finishMs += ready - start
    assert.ok(size >= 0)
    if (!size) return
    const result = JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), size)))
    stats.decodeMs += performance.now() - ready
    return result
  }
  const summary = page(() => api.feed(0, 1))
  for (let steps = page(api.next_steps); steps; steps = page(api.next_steps))
    summary.tokenUsage.steps.push(...steps)
  assert.equal(summary.bytesRead, bytes)
  assert.equal(summary.diagnostics.count, 0)
  assert.equal(summary.tokenUsage.total.total, summary.tokenUsage.steps.length)
  return { stats, records: summary.recordCount }
}

function profile(name, chunks, expected) {
  const samples = []
  for (let i = 0; i <= 5; i++) {
    const { stats, records } = measure(chunks)
    assert.equal(records, expected)
    if (i) samples.push(stats)
  }
  const report = {}
  for (const key of Object.keys(samples[0])) {
    const sorted = samples.map((sample) => sample[key]).sort((a, b) => a - b)
    report[key] = [sorted[0], sorted[2], sorted[4]].map((x) => +x.toFixed(3))
  }
  console.log(name, report)
}

const wide = encode(block(4096))
profile('100 MiB, 4096 B lines', Array(1600).fill(wide), 25600)
profile('10 MiB, 128 B lines', Array(160).fill(encode(block(128))), 81920)
profile(
  '512 MiB skipped field',
  [
    wide,
    encode('{"type":"compacted","skip":"'),
    ...Array(8192).fill(new Uint8Array(65536).fill(65)),
    encode('"}\n')
  ],
  17
)
