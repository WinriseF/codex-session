import assert from 'node:assert/strict'
import { it, describe, mock } from 'node:test'
import { indexedRecords } from '../dist/index.js'
import { parseDetail } from '../dist/audit/index.js'
describe('readJsonlFile', () => {
  it('only snapshots detail imports and preserves byte ranges, malformed lines and file metadata', async () => {
    for (const prefix of ['', '\ufeff']) {
      const line = JSON.stringify({ type: 'event_msg', payload: { message: '中文🌊'.repeat(25000) } })
      const file = new File([prefix, 'invalid\r\n\r\n', line, '\n'], 'rollout.jsonl', {
        type: 'application/x-ndjson',
        lastModified: 1234
      })
      const { snapshot: source } = await parseDetail(file)
      const records = await Array.fromAsync(indexedRecords(source))
      assert.notEqual(source, file)
      for (const key of ['name', 'type', 'lastModified', 'size']) assert.equal(source[key], file[key])
      assert.equal(
        Buffer.from(await source.arrayBuffer()).equals(Buffer.from(await file.arrayBuffer())),
        true
      )
      const { byteStart, byteEnd } = records[1]
      assert.equal(await source.slice(byteStart, byteEnd).text(), line)
    }
  })
  it('保留物理行号并在 BOM、空行和损坏行后继续', async () => {
    const file = new File(
      [
        '\ufeff{"type":"session_meta","payload":{}}\r\n\r\nnot-json\n{"type":"event_msg","payload":{"type":"task_complete"}}'
      ],
      'session.jsonl'
    )
    const records = await Array.fromAsync(indexedRecords(file))
    assert.equal(records.length, 3)
    assert.deepEqual(
      records.map((item) => item.line),
      [1, 3, 4]
    )
    assert.ok(records[1].diagnostic)
    assert.equal(records[2].type, 'event_msg')
  })
  it('逐字节读取时保留跨块中文、表情、CRLF 和源字节范围', async () => {
    const stream = mock.method(Blob.prototype, 'stream', function () {
      const blob = this
      return new ReadableStream({
        async start(controller) {
          const bytes = new Uint8Array(await blob.arrayBuffer())
          for (let offset = 0; offset < bytes.length; offset++)
            controller.enqueue(bytes.subarray(offset, offset + 1))
          controller.close()
        }
      })
    })
    try {
      const first = '{"type":"session_meta","payload":{"id":"中文🌊"}}'
      const last = '{"type":"event_msg","payload":{"text":"第二行"}}'
      const file = new File(['\ufeff' + first + '\r\n\n' + last], 'utf8.jsonl')
      const records = await Array.fromAsync(indexedRecords(file))
      assert.equal(
        records.every((row) => !row.diagnostic),
        true
      )
      assert.equal(records.at(-1)?.line, 3)
      assert.deepEqual(
        records.map((item) => item.line),
        [1, 3]
      )
      assert.partialDeepStrictEqual(await records[0].read(), { payload: { id: '中文🌊' } })
      assert.partialDeepStrictEqual(await records[1].read(), { payload: { text: '第二行' } })
      for (const [index, expected] of [first, last].entries()) {
        const ref = records[index]
        assert.equal(await file.slice(ref.byteStart, ref.byteEnd).text(), expected)
      }
    } finally {
      stream.mock.restore()
    }
  })
})
