// Use identical decoded bytes and stream widths. Keep fixture generation,
// compilation, byte checks and summary comparisons outside measured intervals.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { createEngine } from '../dist/index.js'
import { decode } from '../dist/compression.js'
import { block } from './benchmark.mjs'

const zstdWasm = await WebAssembly.compile(readFileSync(new URL('../dist/zstd.wasm', import.meta.url)))
const engine = await createEngine()
const signal = new AbortController().signal
const native = { name: 'Node Zstd', compression: 'zstd' }
const modes = [native, { ...native, name: 'WASM Zstd', zstdWasm }, { name: 'Gzip', compression: 'gzip' }]
const digest = () => createHash('sha256')
const times = new Map()

function media() {
  const bytes = Buffer.alloc(12 * 1024 ** 2)
  let seed = 42
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    bytes[i] = seed >>> 24
  }
  return Buffer.from(
    block(4096) + JSON.stringify({ type: 'compacted', payload: { image: bytes.toString('base64') } }) + '\n'
  )
}

try {
  for (const [name, raw] of [
    ['text', Buffer.from(block(1024).repeat(256))],
    ['media', media()]
  ]) {
    const fixture = { gzip: gzipSync(raw), zstd: zstdCompressSync(raw) }
    const expected = await engine.summarize(raw)
    const hash = digest().update(raw).digest('hex')
    for (const width of [64 * 1024, 1024 * 1024]) {
      for (let round = 0; round <= 6; round++) {
        for (const mode of modes) {
          const data = fixture[mode.compression]
          async function* input() {
            for (let i = 0; i < data.length; i += width) yield data.subarray(i, i + width)
          }
          const opts = { ...mode, input: input() }
          const check = round === 0 ? digest() : null
          let size = 0
          const start = performance.now()
          for await (const part of decode(opts.input, opts, signal)) {
            size += part.length
            check?.update(part)
          }
          const middle = performance.now()
          const summary = await engine.summarize({ ...opts, input: input() })
          const end = performance.now()
          assert.equal(size, raw.length)
          if (check) assert.equal(check.digest('hex'), hash)
          assert.deepEqual(summary, expected)
          if (round) {
            const key = [name, width / 1024 + ' KiB', mode.name].join(' / ')
            if (!times.has(key))
              times.set(key, { encoded: data.length, decoded: raw.length, decode: [], summary: [] })
            const sample = times.get(key)
            sample.decode.push(middle - start)
            sample.summary.push(end - middle)
          }
        }
        modes.push(modes.shift())
      }
    }
  }
} finally {
  engine.dispose()
}
function report(values) {
  const sorted = values.sort((a, b) => a - b)
  return [sorted[0], (sorted[2] + sorted[3]) / 2, sorted[5]].map((x) => x.toFixed(2)).join(' / ')
}
console.log('Node', process.version, 'milliseconds, min / median / max over six rotations')
console.table(
  [...times].map(([name, { encoded, decoded, decode, summary }]) => ({
    name,
    encoded,
    decoded,
    decode: report(decode),
    decodeAndSummarize: report(summary)
  }))
)
