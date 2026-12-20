import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createArchive, indexedRecords, restoreArchive } from '@winrisef/codex-session'
import {
  compareMedia,
  defaults,
  inspectEvent,
  prepare,
  scanSessionCompression
} from '@winrisef/codex-session/audit'

function fixture(size = 70001) {
  const image = 'data:image/png;base64,' + Buffer.alloc(size, 32).toString('base64')
  const kept = 'data:image/png;base64,QUJD'
  const row = JSON.stringify({
    type: 'compacted',
    payload: { message: '原件🌲', replacement_history: [{ image_url: image }, { image_url: kept }] }
  })
  const bytes = Buffer.from('\uFEFF' + row + '\r\n' + row)
  return { file: new File([bytes], 'input.jsonl'), row, bytes, kept }
}
const plan = (sequence) => ({
  plan: new Map([[sequence, ['inline-media']]]),
  keep: new Map([[sequence, [1]]]),
  options: defaults
})

// Stop a real range read until after cancellation. No wall-clock timeout
// and no assumption that cancelling a wait cancels the underlying provider.
async function cancelSlice(source, start, run, expected = 'ABORTED') {
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const slice = source.slice.bind(source)
  source.slice = (from, to) => {
    const part = slice(from, to)
    if (from === start)
      part.arrayBuffer = async () => {
        entered.resolve()
        await release.promise
        throw Error('late provider failure')
      }
    return part
  }
  const outcome = run(controller.signal).then(
    () => 'completed',
    (e) => (e.name === 'AbortError' ? e.name : e.code)
  )
  try {
    await entered.promise
    controller.abort()
    assert.equal(await Promise.race([outcome, setImmediate('blocked')]), expected)
  } finally {
    release.resolve()
    delete source.slice
    await outcome
  }
}

test('CSAR1 rejects changes in header, manifest and payload, then restores exact shared bytes', async () => {
  const { file, bytes } = fixture()
  const { blob } = await createArchive(['a', 'b'].map((id) => ({ id, blob: file })))
  const packed = Buffer.from(await blob.arrayBuffer())
  const body = 78 + parseInt(packed.toString('ascii', 6, 14), 16)
  for (const pos of [0, 6, 24, 78, body - 1, body, packed.length - 1]) {
    const changed = Buffer.from(packed)
    changed[pos] ^= 1
    await assert.rejects(restoreArchive(new Blob([changed])), { code: 'INVALID_ARCHIVE' })
  }
  for (const hash of ['auto', 'wasm']) {
    const restored = await restoreArchive(blob, { hash })
    assert.deepEqual(
      restored.map((f) => f.id),
      ['a', 'b']
    )
    for (const f of restored) assert.deepEqual(Buffer.from(await f.blob.arrayBuffer()), bytes)
  }
})

test('restore stops waiting for a stalled header or manifest, then accepts the same archive', async () => {
  const { file, bytes } = fixture(5)
  const { blob } = await createArchive([{ id: 'one', blob: file }])
  for (const start of [0, 78]) {
    await cancelSlice(blob, start, (signal) => restoreArchive(blob, { signal }))
    const [result] = await restoreArchive(blob)
    assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), bytes)
  }
})

test('indexed record reads abandon a blocked slice and a fresh reader can retry', async () => {
  const { file } = fixture(24)
  const controller = new AbortController()
  const [record] = await Array.fromAsync(indexedRecords(file, { signal: controller.signal }))
  let reads = 0
  const slice = file.slice.bind(file)
  file.slice = (start, end) => {
    const part = slice(start, end)
    part.arrayBuffer = async () => {
      reads++
      return new ArrayBuffer(0)
    }
    return part
  }
  const pending = record.read()
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  delete file.slice
  assert.equal(reads, 0)
  await cancelSlice(file, record.byteStart, async (signal) => {
    const [row] = await Array.fromAsync(indexedRecords(file, { signal }))
    return row.read()
  })
  const [retry] = await Array.fromAsync(indexedRecords(file))
  assert.equal((await retry.read()).payload.message, '原件🌲')
})

test('inspecting a single event cancels a pending range read and can retry', async () => {
  const file = new File(
    ['{"type":"event_msg","payload":{"type":"user_message","message":"hello"}}'],
    'one.jsonl'
  )
  const event = { kind: 'user', refs: [{ line: 1, byteStart: 0, byteEnd: file.size }] }
  const expected = await inspectEvent(file, event)
  await cancelSlice(file, 0, (signal) => inspectEvent(file, event, signal), 'AbortError')
  assert.deepEqual(await inspectEvent(file, event), expected)
})

test('compaction preserves original bytes and attachment choices after cancellation and replacement', async () => {
  const { file, bytes, kept, row } = fixture()
  const scan = await scanSessionCompression(file)
  const cache = new Map()
  const edits = plan(1)
  await assert.rejects(prepare(file, scan, edits, cache, AbortSignal.abort()), { name: 'AbortError' })
  const copy = await prepare(file, scan, edits, cache)
  const before = [...cache]
  const changed = Buffer.from(bytes)
  changed[changed.length - 2] ^= 1
  await assert.rejects(prepare(new File([changed], file.name), scan, edits, cache), {
    code: 'SOURCE_MISMATCH'
  })
  assert.deepEqual([...cache], before)
  const exported = Buffer.from(await copy.blob.arrayBuffer())
  assert.deepEqual(exported.subarray(0, 3), bytes.subarray(0, 3))
  const untouched = Buffer.from('\r\n' + row)
  assert.deepEqual(exported.subarray(-untouched.length), untouched)
  const edited = JSON.parse(exported.toString('utf8').split('\n')[1])
  assert.equal(edited.payload.replacement_history[1].image_url, kept)
  assert.match(edited.payload.replacement_history[0].image_url, /裁剪/)
  const retry = await prepare(file, scan, edits, cache)
  assert.deepEqual(Buffer.from(await retry.blob.arrayBuffer()), exported)
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
})

test('aborting a small pending edit or retained attachment check leaves the last cache usable', async () => {
  const { file } = fixture(200)
  const scan = await scanSessionCompression(file)
  const cache = new Map()
  const first = await prepare(file, scan, plan(1), cache)
  const before = cache.get(1)
  assert.ok(before)
  for (const start of [0, scan.rows[1].ref.byteStart]) {
    await cancelSlice(file, start, (signal) => prepare(file, scan, plan(2), cache, signal), 'AbortError')
    assert.equal(cache.size, 1)
    assert.equal(cache.get(1), before)
  }
  await cancelSlice(
    file,
    scan.rows[0].ref.byteStart,
    (signal) => compareMedia(file, scan.rows, plan(1), cache, signal),
    'AbortError'
  )
  const retry = await prepare(file, scan, plan(1), cache)
  assert.deepEqual(await retry.blob.arrayBuffer(), await first.blob.arrayBuffer())
  assert.equal(cache.get(1), before)
  await prepare(file, scan, plan(2), cache)
  assert.deepEqual([...cache.keys()], [2])
})

test('aborting from the last progress callback prevents publishing a completed scan', async () => {
  const { file } = fixture(10)
  const ctrl = new AbortController()
  await assert.rejects(
    scanSessionCompression(
      file,
      ({ bytesRead }) => {
        if (bytesRead === file.size) ctrl.abort()
      },
      ctrl.signal
    ),
    { code: 'ABORTED' }
  )
  assert.equal((await scanSessionCompression(file)).rows.length, 2)
})
