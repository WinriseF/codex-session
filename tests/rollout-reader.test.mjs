import assert from 'node:assert/strict'
import { it } from 'node:test'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { decodeInput } from '../dist/index.js'
import { conversationPages } from '../dist/audit/index.js'
const row = (role, text) =>
  JSON.stringify({
    type: 'response_item',
    payload: {
      role,
      type: 'message',
      content: [
        { type: 'input_text', text },
        { type: 'input_image', image_url: 'PRIVATE' }
      ]
    }
  })
const mirror = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '你好🌏' } })
const input = [
  row('developer', 'PRIVATE'),
  row('user', '你好🌏'),
  mirror,
  JSON.stringify({ type: 'compacted', payload: { replacement_history: [row('user', 'PRIVATE')] } }),
  row('assistant', 'first'),
  row('user', 'next')
].join('\r\n')
for (const name of ['jsonl', 'jsonl.gz', 'jsonl.zst'])
  it('pages ' + name + ' without instructions, attachments, duplicates or lost physical lines', async () => {
    const file = new File(
      [name.endsWith('.gz') ? gzipSync(input) : name.endsWith('.zst') ? zstdCompressSync(input) : input],
      'a.' + name
    )
    const pages = []
    for await (const page of conversationPages(decodeInput(file), 1024, 1)) pages.push(page)
    assert.equal(pages.at(-1)?.end, true)
    assert.deepEqual(
      pages.flatMap((p) => p.messages),
      [
        { role: 'user', text: '你好🌏', line: 2 },
        { role: 'assistant', text: 'first', line: 5 },
        { role: 'user', text: 'next', line: 6 }
      ]
    )
  })
it('resumes across multibyte character boundaries and releases the decoder when cancelled', async () => {
  let reads = 0,
    closed = false
  async function* chunks() {
    try {
      for (const b of new TextEncoder().encode(input)) {
        reads++
        yield new Uint8Array([b])
      }
    } finally {
      closed = true
    }
  }
  const reader = conversationPages(chunks(), 31)
  const page = await reader.next()
  assert.equal(page.done, false)
  assert.equal(reads, 31)
  while (true) {
    const result = await reader.next()
    if (result.done) throw Error('no user message')
    if (result.value.messages.length) {
      assert.equal(result.value.messages[0].text, '你好🌏')
      break
    }
  }
  await reader.return(undefined)
  assert.equal(closed, true)
})
it('skips oversized history and caps excerpts without losing the following row', async () => {
  const source = new File(
    [row('user', 'X'.repeat(600000)) + '\n' + row('assistant', 'Y'.repeat(5000))],
    'a.jsonl'
  )
  const pages = []
  for await (const page of conversationPages(decodeInput(source), 128 * 1024)) pages.push(page)
  assert.equal(
    pages.reduce((sum, p) => sum + p.skipped, 0),
    1
  )
  assert.deepEqual(
    pages.flatMap((p) => p.messages),
    [{ line: 2, role: 'assistant', text: 'Y'.repeat(2048) + '…' }]
  )
})
