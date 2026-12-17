// Synthetic, deterministic long-range repetitions. Encoding is out of band.
import { constants as c, gzipSync, gunzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createArchive, restoreArchive } from '../dist/index.js'
import assert from 'node:assert/strict'
let state = 42
function noise(size) {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    bytes[i] = state >>> 24
  }
  return bytes.toString('base64')
}
const url = 'data:image/png;base64,' + noise(2 * 1024 ** 2)
const row = (image_url) =>
  JSON.stringify({ type: 'compacted', payload: { replacement_history: [{ image_url }] } }) + '\n'
const raw = Buffer.from(row(url) + row('data:image/png;base64,' + noise(7 * 1024 ** 2)) + row(url))
const input = new Blob([raw])
const archive = await createArchive([{ id: 'one', blob: input }])
const packed = Buffer.from(await archive.blob.arrayBuffer())
const sizes = { raw: raw.length, archive: packed.length }
const ldm = { params: { [c.ZSTD_c_windowLog]: 25, [c.ZSTD_c_enableLongDistanceMatching]: 1 } }
for (const [label, encode, decode] of [
  ['gzip', gzipSync, gunzipSync],
  ['zstd', zstdCompressSync, zstdDecompressSync],
  ['zstdLdm', (data) => zstdCompressSync(data, ldm), zstdDecompressSync]
]) {
  for (const [key, bytes] of [
    [label, raw],
    ['archive+' + label, packed]
  ]) {
    const encoded = encode(bytes)
    assert.deepEqual(decode(encoded), bytes)
    sizes[key] = encoded.length
  }
}
const restored = await restoreArchive(archive.blob)
assert.deepEqual(Buffer.from(await restored[0].blob.arrayBuffer()), raw)
console.table(sizes)

// Keep construction, restore verification and source generation separate.
const { scanImages } = await import('../dist/index.js')
const reports = []
for (const hash of ['wasm', 'auto']) {
  const t = performance.now()
  const scan = await scanImages(input, { hash })
  const build = performance.now()
  const pack = await createArchive([{ id: 'one', blob: input }], { hash })
  const restore = performance.now()
  const [item] = await restoreArchive(pack.blob, { hash })
  const end = performance.now()
  assert.deepEqual(Buffer.from(await item.blob.arrayBuffer()), raw)
  assert.deepEqual(Buffer.from(await pack.blob.arrayBuffer()), packed)
  if (reports.length) assert.deepEqual(scan, reports[0])
  reports.push(scan)
  console.log(hash, { scanMs: build - t, packMs: restore - build, restoreMs: end - restore })
}

// Count history candidates independently from archive construction.
const { scanSessionCompression, defaults, prepare, presetPlan } = await import('../dist/audit/index.js')
const source = new File([input], 'history.jsonl')
const started = performance.now()
const scan = await scanSessionCompression(source)
const scanMs = performance.now() - started
const mediaBytes = scan.rows.reduce((total, r) => total + r.mediaBytes, 0)
assert.equal(scan.rows.length, 3)
assert.equal(mediaBytes, raw.length - 3 * Buffer.byteLength(row('')))
assert.equal(
  scan.rules.find((r) => r.id === 'compaction-history').candidateBytes,
  mediaBytes + 3 * Buffer.byteLength('[{"image_url":""}]')
)
const edits = { plan: presetPlan(scan.rows, 'deep'), keep: new Map(), options: defaults }
const detached = structuredClone(scan)
const startEdit = performance.now()
const fast = await prepare(source, scan, edits)
const startFull = performance.now()
const full = await prepare(source, detached, edits)
const endEdit = performance.now()
assert.deepEqual(await fast.blob.arrayBuffer(), await full.blob.arrayBuffer())
assert.equal(fast.report.rewrittenRecords, 3)
console.log('History scan', {
  scanMs,
  mediaBytes,
  rangeEditMs: startFull - startEdit,
  fullEditMs: endEdit - startFull
})
