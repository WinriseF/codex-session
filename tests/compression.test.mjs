import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync, zstdCompressSync, constants } from 'node:zlib'
import { createEngine, createSessionDatabase, summarizeMany } from '../dist/index.js'

const sample = readFileSync('tests/fixtures/usage.jsonl')
const zstd = (input) => zstdCompressSync(input, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const splits = async function* (input, width) {
  for (let i = 0; i < input.length; i += width) yield input.subarray(i, i + width)
}
async function index(engine, input) {
  const result = []
  for await (const batch of engine.scan(input)) result.push(...batch.records)
  return result
}

for (const [compression, extension, encode] of [
  ['zstd', 'zst', zstd],
  ['gzip', 'gz', gzipSync]
]) {
  test(
    compression + ' one-byte reads, byte positions, File detection, batch and physical storage',
    async () => {
      const engine = await createEngine()
      const raw = Buffer.concat([
        Buffer.from('\uFEFF'),
        sample,
        Buffer.from('{"type":"compacted","skip":"' + 'A'.repeat(500000) + '"}')
      ])
      const bytes = encode(raw)
      const file = new File([bytes], 'demo.JSONL.' + extension)
      const expected = await engine.summarize(raw)
      assert.deepEqual(await engine.summarize(file), expected)
      assert.deepEqual(await engine.summarize({ compression, input: splits(bytes, 1) }), expected)
      assert.deepEqual(await index(engine, file), await index(engine, raw))
      for await (const item of summarizeMany([file, { compression, input: bytes }]))
        assert.deepEqual(item.summary, expected)
      const db = await createSessionDatabase()
      await db.import([
        { sourceId: 'a', input: file },
        { sourceId: 'b', input: { compression, input: splits(bytes, 17) } }
      ])
      assert.equal(db.query().storage.totalBytes, 2 * bytes.length)
      assert.equal(db.sessionDetail('a').summary.bytesRead, raw.length)
      assert.equal(db.query().totalTokens, 300)
      db.dispose()
      engine.dispose()
    }
  )
  test(
    compression + ' rejects corrupt or truncated imports atomically and cancels stalled sources',
    async () => {
      const db = await createSessionDatabase()
      await db.import([{ sourceId: 'a', input: sample }])
      const bytes = encode(sample)
      const damaged = Buffer.from(bytes)
      damaged[damaged.length - 1] ^= 1
      const load = (input, opts = {}, signal) =>
        db.import([{ sourceId: 'a', input: { compression, input, ...opts } }], { signal })
      for (const input of [bytes.subarray(0, bytes.length - 1), damaged, Buffer.from('bad header')]) {
        await assert.rejects(load(input), { code: 'DECOMPRESSION_FAILED' })
      }
      await assert.rejects(load(bytes, { maxDecodedBytes: sample.length - 1 }), { code: 'RESOURCE_LIMIT' })
      const controller = new AbortController()
      const stream = new ReadableStream()
      const job = load(stream, {}, controller.signal)
      setTimeout(() => controller.abort(), 5)
      await assert.rejects(job, { code: 'ABORTED' })
      assert.equal(stream.locked, false)
      assert.equal(db.query().totalTokens, 150)
      db.dispose()
    }
  )
}

test('zstd handles split frames, skippable frames and large incompressible blocks', async () => {
  const engine = await createEngine()
  let seed = 12
  const text = Buffer.alloc(1700000)
  for (let i = 0; i < text.length; i++) {
    seed = (seed * 16807) % 2147483647
    text[i] = 65 + (seed % 26)
  }
  const raw = Buffer.concat([Buffer.from('{"type":"compacted","skip":"'), text, Buffer.from('"}\n'), sample])
  const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3])
  const input = Buffer.concat([zstd(raw.subarray(0, 37)), skip, zstd(raw.subarray(37))])
  const expected = await engine.summarize(raw)
  const wasm = readFileSync('dist/zstd.wasm')
  for (const width of [521, 65536, input.length])
    assert.deepEqual(
      await engine.summarize({ input: splits(input, width), compression: 'zstd', zstdWasm: wasm }),
      expected
    )
  await assert.rejects(
    engine.summarize({ input: Buffer.concat([input, skip.subarray(0, -1)]), compression: 'zstd' }),
    { code: 'DECOMPRESSION_FAILED' }
  )
  await assert.rejects(engine.summarize({ input, compression: 'zstd', zstdWasm: new Uint8Array() }), {
    code: 'WASM_INIT'
  })
  engine.dispose()
})

test('WASM verifies frame checksums, size and end-of-stream across chunk boundaries', async () => {
  const engine = await createEngine()
  const zstdWasm = readFileSync('dist/zstd.wasm')
  const bytes = zstd(sample)
  const corrupt = Buffer.from(bytes)
  corrupt[corrupt.length - 2] ^= 1
  for (const data of [corrupt, bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.from('!')])]) {
    await assert.rejects(engine.summarize({ compression: 'zstd', input: splits(data, 1), zstdWasm }), {
      code: 'DECOMPRESSION_FAILED'
    })
  }
  const file = new File([sample], 'already-decoded.jsonl.zst')
  assert.equal((await engine.summarize({ compression: 'none', input: file })).recordCount, 4)
  engine.dispose()
})
