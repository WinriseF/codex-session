import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { scanImages, createArchive, restoreArchive } from '../dist/index.js'
const hash = (v) => createHash('sha256').update(v).digest('hex')
const binary = Buffer.alloc(205001, 255)
const url = 'data:image/png;base64,' + binary.toString('base64')
const row = (value, type = 'response_item') => JSON.stringify({ type, payload: { image_url: value } })
const body = Buffer.from(
  '\ufeff' +
    row(url) +
    '\r\n' +
    row(url, 'compacted') +
    '\n' +
    row(url.replace(/=+$/, '')) +
    '\n' +
    row(url) +
    '!'
)
test('hash raw and decoded identities separately across pages and discard malformed rows', async () => {
  const r = await scanImages(new Blob([body]))
  assert.equal(r.sha256, hash(body))
  assert.equal(r.images.length, 3)
  assert.equal(r.uniqueImages, 1)
  assert.equal(r.uniqueStrings, 2)
  assert.equal(r.duplicateBytes, url.length)
  assert.equal(r.snapshotBytes, url.length)
  assert.equal(r.images[1].distanceBytes, r.images[1].byteStart - r.images[0].byteStart)
  for (const [i, image] of r.images.entries()) {
    assert.equal(image.line, i + 1)
    assert.equal(image.binarySha256, hash(binary))
    assert.equal(image.binaryBytes, binary.length)
    assert.equal(image.rawSha256, hash(body.subarray(image.byteStart, image.byteEnd)))
  }
})
test('joint archive shares only identical strings, restores exact bytes and detects tampering', async () => {
  const input = [
    { id: 'a', blob: new Blob([body]) },
    { id: 'b', blob: new Blob([row(url)]) },
    { id: 'empty', blob: new Blob([]) }
  ]
  const packed = await createArchive(input)
  assert.equal(packed.duplicateBytes, url.length * 2)
  assert.ok(packed.archiveBytes < packed.sourceBytes)
  const restored = await restoreArchive(packed.blob)
  for (const [i, { id, blob }] of restored.entries()) {
    assert.equal(id, input[i].id)
    assert.deepEqual(await blob.arrayBuffer(), await input[i].blob.arrayBuffer())
  }
  await assert.rejects(restoreArchive(packed.blob, { maxRestoredBytes: packed.sourceBytes - 1 }), {
    code: 'RESOURCE_LIMIT'
  })
  const damaged = new Uint8Array(await packed.blob.arrayBuffer())
  damaged[damaged.length - 1] ^= 1
  for (const blob of [
    new Blob([damaged]),
    packed.blob.slice(0, -1),
    packed.blob.slice(1),
    new Blob([packed.blob, '!'])
  ])
    await assert.rejects(restoreArchive(blob), { code: 'INVALID_ARCHIVE' })
  await assert.rejects(createArchive([input[0], input[0]]), { code: 'INVALID_ARCHIVE' })
})
test('escaped slash, arbitrary splits and rejected base64 never change reconstruction', async () => {
  const encoded = row('data:image/png;base64,////').replaceAll('/', '\\/')
  const text = encoded + '\n' + row('data:image/png;base64,Y!==') + '\n' + row('other')
  class ByteBlob extends Blob {
    stream() {
      const src = Buffer.from(text)
      let i = 0
      return new ReadableStream({
        pull(c) {
          if (i === src.length) c.close()
          else c.enqueue(src.subarray(i, ++i))
        }
      })
    }
  }
  const blob = new ByteBlob([text])
  const r = await scanImages(blob)
  assert.equal(r.images.length, 1)
  assert.equal(r.images[0].binarySha256, hash(Buffer.alloc(3, 255)))
  assert.equal(
    (await restoreArchive((await createArchive([{ id: 'a', blob }])).blob))[0].blob.size,
    blob.size
  )
  await assert.rejects(scanImages(blob, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
})

test('only media fields participate, even when a message or opaque field looks like an image', async () => {
  const data = 'data:image/png;base64,YQ=='
  const record = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'reasoning',
      encrypted_content: data,
      message: data,
      images: [data, data],
      content: [{ type: 'input_image', image_url: data }]
    }
  })
  const report = await scanImages(new Blob([record]))
  assert.equal(report.images.length, 3)
  assert.equal(report.duplicateBytes, 2 * data.length)
})

test('a correct manifest hash cannot hide missing or out-of-order resources', async () => {
  const { blob } = await createArchive([{ id: 'a', blob: new Blob([row(url)]) }])
  const len = parseInt(await blob.slice(6, 14).text(), 16)
  const original = await blob.slice(78, 78 + len).text()
  for (const ref of [-1, 1, 3, 0.5, null]) {
    const manifest = JSON.parse(original)
    manifest.files[0].parts[0] = ref
    const raw = Buffer.from(JSON.stringify(manifest))
    const forged = new Blob([
      'CSAR1\n',
      raw.length.toString(16).padStart(8, '0'),
      hash(raw),
      raw,
      blob.slice(78 + len)
    ])
    await assert.rejects(restoreArchive(forged), { code: 'INVALID_ARCHIVE' })
  }
})

test('cancellation releases a stalled media stream and failed reads do not leak original errors', async () => {
  let ready
  const started = new Promise((resolve) => {
    ready = resolve
  })
  const source = new ReadableStream(
    {
      pull() {
        ready()
      }
    },
    { highWaterMark: 0 }
  )
  const ctrl = new AbortController()
  const pending = scanImages(
    new (class extends Blob {
      stream() {
        return source
      }
    })(),
    { signal: ctrl.signal }
  )
  await started
  ctrl.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  assert.equal(source.locked, false)
  const broken = new (class extends Blob {
    stream() {
      throw Error('sensitive path')
    }
  })()
  await assert.rejects(scanImages(broken), { code: 'INPUT_READ', message: 'INPUT_READ' })
})

test('Rust archive planner keeps legacy CSAR1 byte layout and ordered references across pages', async () => {
  const bare = Buffer.from('{"type":"session_meta"}\n')
  const id = '目录/🌊.jsonl'
  const manifest = Buffer.from(
    JSON.stringify({
      files: [{ id, size: bare.length, sha256: hash(bare), parts: [0] }],
      lengths: [bare.length]
    })
  )
  const old = new Blob([
    'CSAR1\n',
    manifest.length.toString(16).padStart(8, '0'),
    hash(manifest),
    manifest,
    bare
  ])
  const next = await createArchive([{ id, blob: new Blob([bare]) }])
  assert.deepEqual(await next.blob.arrayBuffer(), await old.arrayBuffer())
  assert.equal((await restoreArchive(old))[0].id, id)
  const long = '文'.repeat(3900)
  const files = Array.from({ length: 8 }, (_, i) => ({ id: long + i, blob: new Blob([i + '']) }))
  const packed = await createArchive(files)
  assert.ok(packed.blob.size > 65536)
  const out = await restoreArchive(packed.blob)
  assert.deepEqual(
    await Promise.all(out.map((f) => f.blob.text())),
    files.map((_, i) => String(i))
  )
})

test('native and portable digests agree across partial, invalid and abandoned images', async () => {
  const images = [
    url,
    url + '!',
    'data:image/png;base64,YQ',
    'data:image/png;base64,////',
    'data:image/png;base64,YQ=='
  ]
  const data = [
    row(url) + '!',
    JSON.stringify({ type: 'response_item', payload: { images } }).replaceAll('/', '\\/'),
    row(url),
    row(url, 'compacted').slice(0, -30)
  ].join('\n')
  const source = new Blob([data])
  const portable = { hash: 'wasm' }
  const expected = await scanImages(source, portable)
  assert.equal(expected.images.length, 5)
  assert.deepEqual(await scanImages(source), expected)
  const input = [
    { id: 'test', blob: source },
    { id: 'empty', blob: new Blob([]) }
  ]
  const a = await createArchive(input),
    b = await createArchive(input, portable)
  assert.deepEqual(await a.blob.arrayBuffer(), await b.blob.arrayBuffer())
  for (const [pack, options] of [
    [a, portable],
    [b, {}]
  ]) {
    const restored = await restoreArchive(pack.blob, options)
    assert.equal(await restored[0].blob.text(), data)
    assert.equal(restored[1].blob.size, 0)
  }
})
