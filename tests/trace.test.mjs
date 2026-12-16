import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zstdCompressSync, gzipSync } from 'node:zlib'
import { inspectTrace } from '../dist/index.js'

const row = (type, payload) => JSON.stringify({ type, payload })
const msg = (role, content) => row('response_item', { type: 'message', role, content })
const input = (...rows) => Buffer.from('\uFEFF' + rows.join('\r\n'))
const call = (call_id, path) =>
  row('response_item', {
    type: 'function_call',
    name: 'read_file',
    arguments: JSON.stringify({ path }),
    call_id
  })
const result = (call_id, output) => row('response_item', { type: 'function_call_output', call_id, output })
const patch = (success, changes) => row('event_msg', { type: 'patch_apply_end', success, changes })

test('message matches preserve physical locations across chunking and skip private or irrelevant data', async () => {
  const data = input(
    msg('user', [
      { type: 'input_text', text: '查找 Test' },
      { type: 'input_image', text: 'other', image_url: 'private' }
    ]),
    msg('developer', 'test'),
    row('compacted', { replacement_history: [{ text: 'test' }] }),
    row('response_item', { type: 'reasoning', encrypted_content: 'test' }),
    msg('assistant', [{ type: 'image', text: 'test' }]),
    '!',
    row('event_msg', { type: 'agent_message', message: 'TEST' })
  )
  const opts = { query: 'TeSt' }
  const report = await inspectTrace(data, opts)
  assert.equal(report.matchingMessages, 2)
  assert.equal(report.invalidRecords, 1)
  assert.equal(report.bytesRead, data.length)
  assert.deepEqual(
    report.messages.map((m) => [m.role, m.source.line]),
    [
      ['user', 1],
      ['assistant', 7]
    ]
  )
  const { byteStart, byteEnd } = report.messages[0].source
  assert.equal(byteStart, 3)
  assert.equal(JSON.parse(data.subarray(byteStart, byteEnd)).payload.role, 'user')
  assert.ok(!JSON.stringify(report).includes('private'))
  async function* singles() {
    for (const b of data) yield Uint8Array.of(b)
  }
  for (const src of [
    singles(),
    new File([zstdCompressSync(data)], 'session.jsonl.zst'),
    new File([gzipSync(data)], 'session.jsonl.gz')
  ])
    assert.deepEqual(await inspectTrace(src, opts), report)
  const capped = await inspectTrace(data, { ...opts, maxMatches: 1 })
  assert.equal(capped.matchingMessages, 2)
  assert.equal(capped.messages.length, 1)
})

test('only explicit unambiguous reads and successful patch changes produce evidence', async () => {
  const data = input(
    result('x', { status: 'completed' }),
    call('x', '../literal'),
    call('y', 'ambiguous'),
    result('y', { success: true }),
    result('y', { success: false }),
    call('z', 'unknown'),
    result('z', '{"success":true}'),
    call('f', 'failed'),
    result('f', { success: true, exit_code: 2 }),
    patch(false, { no: { type: 'delete' } }),
    patch(true, {
      ['a"文']: { type: 'add', unified_diff: 'x'.repeat(2 ** 20) },
      b: { type: 'delete' },
      c: { type: 'update' }
    }),
    patch(true, { bad: { type: 'add' } }) + '!',
    msg('assistant', 'I read a file')
  )
  const { files, invalidRecords } = await inspectTrace(data)
  assert.equal(invalidRecords, 1)
  assert.deepEqual(
    files.map((e) => [e.path, e.operation, e.source.line, e.result?.line]),
    [
      ['../literal', 'read', 2, 1],
      ['a"文', 'add', 11, undefined],
      ['b', 'delete', 11, undefined],
      ['c', 'update', 11, undefined]
    ]
  )
})

test('projection budgets, cancellation and failed reads are explicit', async () => {
  const data = input(
    msg('user', 'x'.repeat(300000)),
    msg('assistant', 'ok'),
    patch(true, { ['f'.repeat(257)]: { type: 'delete' }, short: { type: 'update' } })
  )
  const a = await inspectTrace(data)
  assert.equal(a.truncatedRecords, 2)
  assert.equal(a.matchingMessages, 1)
  assert.equal(a.files[0].path, 'short')
  await assert.rejects(inspectTrace(data, { query: '界'.repeat(2000) }), { code: 'RESOURCE_LIMIT' })
  await assert.rejects(inspectTrace(data, { maxMatches: 100001 }), { code: 'RESOURCE_LIMIT' })
  const ctrl = new AbortController()
  await assert.rejects(inspectTrace(data, { signal: ctrl.signal, onProgress: () => ctrl.abort() }), {
    code: 'ABORTED'
  })
  await assert.rejects(
    inspectTrace(
      new ReadableStream({
        start(c) {
          c.error(Error())
        }
      })
    ),
    { code: 'INPUT_READ' }
  )
})
