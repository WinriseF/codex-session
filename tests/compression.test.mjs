import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync, zstdCompressSync, constants } from 'node:zlib'
import { createEngine, createSessionDatabase, decodeInput, summarizeMany } from '../dist/index.js'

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

test('WASM drains exact output pages and verifies the last frame before committing', async () => {
  const { decode } = await import('../dist/compression.js')
  const zstdWasm = await WebAssembly.compile(readFileSync('dist/zstd.wasm'))
  const signal = new AbortController().signal
  async function unpack(bytes, width) {
    const parts = []
    const input = splits(bytes, width)
    for await (const part of decode(input, { input, compression: 'zstd', zstdWasm }, signal))
      parts.push(Buffer.from(part))
    return Buffer.concat(parts)
  }
  const block = 128 * 1024
  for (const length of [block - 1, block, block + 1, 8 * block]) {
    const raw = Buffer.alloc(length, 97)
    const packed = Buffer.concat([zstd(Buffer.alloc(0)), zstd(raw), zstd(sample)])
    for (const width of [1, packed.length])
      assert.deepEqual(await unpack(packed, width), Buffer.concat([raw, sample]))
    await assert.rejects(unpack(packed.subarray(0, -1), 1), { code: 'DECOMPRESSION_FAILED' })
  }
})

test('native and WASM decoders report the same window budget failure', async () => {
  const engine = await createEngine()
  const input = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 112, 0, 0, 0])
  try {
    for (const zstdWasm of [undefined, readFileSync('dist/zstd.wasm')])
      await assert.rejects(engine.summarize({ input, compression: 'zstd', zstdWasm }), {
        code: 'RESOURCE_LIMIT'
      })
    assert.equal((await engine.summarize(sample)).recordCount, 4)
  } finally {
    engine.dispose()
  }
})

// A skippable frame sets the physical boundary independently of the
// platform's compression ratio. The first JSON record straddles two frames.
function paddedZstd(size) {
  const first = zstd(sample.subarray(0, 37))
  const last = zstd(sample.subarray(37))
  const skip = Buffer.alloc(size - first.length - last.length)
  skip.writeUInt32LE(0x184d2a50)
  skip.writeUInt32LE(skip.length - 8, 4)
  return Buffer.concat([first, skip, last])
}

test('large compressed Files preserve exact pages, partial tails, and decoded offsets', async () => {
  const engine = await createEngine()
  try {
    const expected = await index(engine, sample)
    for (const size of [2 ** 20, 2 ** 21, 2 ** 21 + 1]) {
      const bytes = paddedZstd(size)
      const file = new File([bytes], 'test.jsonl.zst')
      assert.deepEqual(await index(engine, file), expected)
      assert.deepEqual(Buffer.concat(await Array.fromAsync(decodeInput(file))), sample)
      const fallback = new File([bytes], 'ordinary.jsonl.zst')
      fallback.stream = () =>
        new ReadableStream({
          start(c) {
            c.enqueue(bytes)
            c.close()
          }
        })
      assert.deepEqual(await index(engine, fallback), expected)
    }
  } finally {
    engine.dispose()
  }
})

test('WASM Zstd borrows byte pages through short reads and keeps public bytes independent', async () => {
  const zstdWasm = await WebAssembly.compile(readFileSync('dist/zstd.wasm'))
  const engine = await createEngine()
  const bytes = paddedZstd(2 ** 21 + 1)
  const input = new Blob([bytes])
  let pages = 0
  input.stream = () => {
    let offset = 0
    return new ReadableStream({
      type: 'bytes',
      pull(controller) {
        const request = controller.byobRequest
        const part = bytes.subarray(offset, offset + 65537)
        request.view.set(part)
        request.respond(part.length)
        pages++
        offset += part.length
        if (offset === bytes.length) controller.close()
      }
    })
  }
  const source = { compression: 'zstd', input, zstdWasm }
  try {
    assert.deepEqual(await index(engine, source), await index(engine, sample))
    assert.deepEqual(Buffer.concat(await Array.fromAsync(decodeInput(source))), sample)
    assert.equal(pages, 2 * Math.ceil(bytes.length / 65537))
    const partial = new Blob([bytes.subarray(0, -1)])
    await assert.rejects(index(engine, { ...source, input: partial }), { code: 'DECOMPRESSION_FAILED' })
    const fallback = new Blob([bytes])
    fallback.stream = () =>
      new ReadableStream({
        start(c) {
          c.enqueue(bytes)
          c.close()
        }
      })
    assert.deepEqual(await index(engine, { ...source, input: fallback }), await index(engine, sample))
  } finally {
    engine.dispose()
  }
})

test('a failed or cancelled Zstd Blob read releases the stream and preserves a prior import', async () => {
  const db = await createSessionDatabase()
  const sourceId = 'same'
  const bytes = paddedZstd(2 ** 20 + 17)
  const load = (input, signal) => db.import([{ sourceId, input }], { signal })
  try {
    await load(sample)
    const before = db.query()
    for (const size of [bytes.length - 1, bytes.length + 1]) {
      const file = new File([new Uint8Array(size)], 'bad-size.jsonl.zst')
      file.stream = () => new Blob([bytes]).stream()
      await assert.rejects(load(file), { code: 'INPUT_READ' })
      assert.deepEqual(db.query(), before)
    }
    const partial = new File([bytes.subarray(0, -1)], 'incomplete.jsonl.zst')
    await assert.rejects(load(partial), { code: 'DECOMPRESSION_FAILED' })
    assert.deepEqual(db.query(), before)
    const controller = new AbortController()
    let cancelled = false
    const stream = new ReadableStream({
      type: 'bytes',
      pull(c) {
        const request = c.byobRequest
        request.view.set(bytes.subarray(0, 25))
        request.respond(25)
        controller.abort()
      },
      cancel() {
        cancelled = true
      }
    })
    const file = new File([bytes], 'abort.jsonl.zst')
    file.stream = () => stream
    await assert.rejects(load(file, controller.signal), { code: 'ABORTED' })
    assert.equal(stream.locked, false)
    assert.equal(cancelled, true)
    assert.deepEqual(db.query(), before)
    await load(new File([bytes], 'retry.jsonl.zst'))
    assert.equal(db.query().storage.totalBytes, bytes.length)
  } finally {
    db.dispose()
  }
})
