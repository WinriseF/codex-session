import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createSessionTail, createEngine } from '../dist/index.js'

const fixture = await readFile('tests/fixtures/usage.jsonl')
const marker = Buffer.from('{"type":"event_msg"}\n')

test('partial UTF-8, BOM, CRLF and a provisional invalid line agree with replay', async () => {
  const data = Buffer.concat([
    Buffer.from('\ufeff{"type":"session_meta","payload":{"id":"🌲中文"}}\r\n'),
    fixture
  ])
  const engine = await createEngine()
  const tail = await createSessionTail({ sourceId: 'live' })
  let pos = 0
  while (pos < data.length) {
    const end = Math.min(pos + (pos < 70 ? 1 : 41), data.length)
    const progress = []
    const actual = await tail.append(pos, data.subarray(pos, end), { onProgress: (n) => progress.push(n) })
    assert.equal(tail.bytesRead, end)
    assert.equal(progress.at(-1), end)
    const expected = await engine.summarize(data.subarray(0, end), { sourceId: 'live' }).catch((e) => {
      assert.equal(e.code, 'NO_CODEX_RECORDS')
      return null
    })
    assert.deepEqual(actual, expected)
    pos = end
  }
  engine.dispose()
  tail.dispose()
})

test('an unfinished record is counted only once after the newline arrives', async () => {
  const tail = await createSessionTail()
  const first = await tail.append(0, fixture.subarray(0, -1))
  assert.equal(first.tokenUsage.steps.length, 1)
  assert.equal(first.tokenUsage.steps[0].responseRef.lineEnd, fixture.length - 1)
  first.tokenUsage.steps[0].usage.total = 42
  await assert.rejects(tail.append(0, marker), { code: 'OFFSET_MISMATCH' })
  const second = await tail.append(tail.bytesRead, fixture.subarray(-1))
  assert.equal(second.tokenUsage.steps.length, 1)
  assert.equal(second.tokenUsage.steps[0].usage.total, 150)
  assert.equal(second.tokenUsage.steps[0].responseRef.lineEnd, fixture.length)
  assert.deepEqual(await tail.append(tail.bytesRead, new Uint8Array()), second)
  tail.dispose()
  await assert.rejects(tail.append(tail.bytesRead, marker), { code: 'DISPOSED' })
})

test('cross-append pairing preserves ordering, ID deduplication, cumulative resets and pages', async () => {
  const tail = await createSessionTail({ maxDiagnostics: 2 })
  const engine = await createEngine()
  const parts = []
  const response = (i) =>
    JSON.stringify({
      type: 'token_usage_record',
      payload: { response_id: 'r' + i, usage: { total_tokens: 1 }, model: 'm' + i }
    }) + '\n'
  const legacy = (i) =>
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { total_tokens: i }, last_token_usage: { total_tokens: 1 } }
      }
    }) + '\n'
  for (const part of [
    response(0),
    legacy(1),
    response(0),
    legacy(2),
    '!\n!\n!\n',
    legacy(1),
    Array.from({ length: 900 }, (_, i) => response(i + 1)).join('')
  ]) {
    parts.push(part)
    assert.deepEqual(
      await tail.append(tail.bytesRead, new Blob([part])),
      await engine.summarize(new Blob(parts), { maxDiagnostics: 2 })
    )
  }
  engine.dispose()
  tail.dispose()
})

test('a pre-abort or busy call cannot consume data, mid-stream failure invalidates the tail', async () => {
  const tail = await createSessionTail()
  await assert.rejects(tail.append(0, marker, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  const ctrl = new AbortController()
  const source = new ReadableStream({
    start(c) {
      c.enqueue(marker)
    }
  })
  const task = tail.append(0, source, { signal: ctrl.signal })
  await assert.rejects(tail.append(0, marker), { code: 'ENGINE_BUSY' })
  ctrl.abort()
  await assert.rejects(task, { code: 'ABORTED' })
  assert.equal(source.locked, false)
  await assert.rejects(tail.append(0, marker), { code: 'DISPOSED' })
  const failed = await createSessionTail()
  async function* broken() {
    yield marker
    throw Error('sensitive')
  }
  await assert.rejects(failed.append(0, broken()), { code: 'INPUT_READ' })
  await assert.rejects(failed.append(0, marker), { code: 'DISPOSED' })
})

test('sample limit covers the entire lifetime of the tail', async () => {
  const tail = await createSessionTail({ maxSamples: 2 })
  await tail.append(0, fixture)
  await assert.rejects(
    tail.append(
      tail.bytesRead,
      Buffer.from('{"type":"token_usage_record","payload":{"usage":{"total_tokens":1}}}\n')
    ),
    { code: 'RESOURCE_LIMIT' }
  )
  assert.equal(tail.bytesRead, fixture.length)
  await assert.rejects(tail.append(tail.bytesRead, marker), { code: 'DISPOSED' })
})
