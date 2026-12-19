import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { scanImages } from '../dist/index.js'
import { analyzeImage, analyzeInlineImage, compareImageSignatures } from '../dist/images.js'

function be(n) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
function chunk(id, ...parts) {
  const b = Buffer.concat([Buffer.from(id), ...parts])
  return Buffer.concat([be(b.length - 4), b, be(crc32(b))])
}
const width = 64,
  height = 32
const rgba = Buffer.alloc(width * height * 4, Buffer.from([12, 34, 56, 255]))
rgba[3] = 0
const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', be(width), be(height), Buffer.from([8, 6, 0, 0, 0])),
  chunk(
    'IDAT',
    deflateSync(
      Buffer.concat(
        Array.from({ length: height }, (_, y) =>
          Buffer.concat([Buffer.of(0), rgba.subarray(y * width * 4, (y + 1) * width * 4)])
        )
      ),
      { level: 0 }
    )
  ),
  chunk('IEND')
])
test('static PNG, straight RGBA and lossless WebP share a signature', async () => {
  const original = await analyzeImage({ width, height, rgba })
  assert.equal(original.webp, undefined)
  const report = await analyzeImage(png, { webp: true })
  assert.equal(report.savedBytes, png.length - report.webp.length)
  assert.ok(report.savedBytes > 0)
  assert.deepEqual(await analyzeImage(report.webp), original)
  assert.equal(compareImageSignatures(original, report).distance, 0)
  const red = await analyzeImage({ width: 1, height: 1, rgba: Uint8Array.of(255, 0, 0, 255) })
  assert.equal(compareImageSignatures(red, { ...red, mean: [0, 0, 255, 255] }).similar, false)
  assert.equal(compareImageSignatures(red, { ...red, width: 2 }).similar, false)
  assert.equal(compareImageSignatures(red, { ...red, hash: '000000000000003f' }).similar, true)
  assert.equal(compareImageSignatures(red, { ...red, hash: '000000000000007f' }).similar, false)
})
test('single gray JPEG block with zero DC and EOB', async () => {
  const table = [1, ...Array(16).fill(0)]
  const jpeg = Uint8Array.of(
    255,
    216,
    255,
    219,
    0,
    67,
    0,
    ...Array(64).fill(1),
    255,
    192,
    0,
    11,
    8,
    0,
    8,
    0,
    8,
    1,
    1,
    17,
    0,
    255,
    196,
    0,
    38,
    0,
    ...table,
    16,
    ...table,
    255,
    218,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0,
    63,
    255,
    217
  )
  const r = await analyzeImage(jpeg, { webp: true })
  assert.deepEqual(r.mean, [128, 128, 128, 255])
  assert.equal((await analyzeImage(r.webp)).hash, r.hash)
})
test('only the selected image range is needed, including escaped slashes', async () => {
  const line = JSON.stringify({
    type: 'response_item',
    payload: { image_url: 'data:image/png;base64,' + png.toString('base64') }
  }).replaceAll('/', '\\/')
  const blob = new Blob(['\ufeff', line, '\r\n'])
  const {
    images: [ref]
  } = await scanImages(blob)
  assert.deepEqual(await analyzeInlineImage(blob, ref), await analyzeImage(png))
  await assert.rejects(analyzeInlineImage(blob, { ...ref, binaryBytes: 0 }), { code: 'INVALID_IMAGE' })
  assert.equal(await blob.slice(3).text(), line + '\r\n')
  blob.slice = () => {
    throw new Error('private path')
  }
  await assert.rejects(analyzeInlineImage(blob, ref), { code: 'INPUT_READ', message: 'INPUT_READ' })
})
test('reject malformed, oversized and aborted inputs', async () => {
  for (const input of [
    png.subarray(0, 35),
    Uint8Array.of(255, 216),
    { width: 2, height: 2, rgba: Uint8Array.of(0) }
  ])
    await assert.rejects(analyzeImage(input), { code: 'INVALID_IMAGE' })
  await assert.rejects(analyzeImage({ width: 16384, height: 1, rgba }), { code: 'RESOURCE_LIMIT' })
  await assert.rejects(analyzeImage(png, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
})
