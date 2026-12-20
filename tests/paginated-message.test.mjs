import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { inspectTrace } from '@winrisef/codex-session'
import {
  conversation,
  conversationPages,
  createTraceIndex,
  inspectTrace as inspectEvent,
  parseDetail,
  scanSessionCompression,
  searchFile,
  searchTrace,
  visibleMessage
} from '@winrisef/codex-session/audit'

const completed = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item } })
const message = (text) => ({ type: 'AgentMessage', id: 'a', content: [{ type: 'Text', text }] })
const asyncItem = (text) => ({ ...message(text), delivery: 'async' })
const normal = (text) => ({
  type: 'response_item',
  payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
})
const encode = (...rows) => Buffer.from('\uFEFF' + rows.map((r) => JSON.stringify(r)).join('\r\n'))
const prompt = '确认发布 🐚'
const notification = completed({
  ...asyncItem(prompt),
  content: [
    { type: 'Text', text: prompt },
    { type: 'Text', text: '是或否' }
  ],
  questions: [{ title: 'private metadata' }]
})
const text = prompt + '\n是或否'
const data = encode(
  { type: 'turn_context', payload: { turn_id: 't' } },
  completed(message('normal')),
  normal('normal'),
  notification,
  {
    type: 'token_usage_record',
    payload: { turn_id: 't', response_id: 'r', usage: { input_tokens: 1, total_tokens: 1 } }
  }
)

test('paginated async messages reach detail, event inspection and export without consuming model steps', async () => {
  const file = new File([zstdCompressSync(data)], 'a.jsonl.zst')
  const { result, snapshot } = await parseDetail(file)
  const answers = result.trajectory.filter((e) => e.kind === 'assistant')
  assert.equal(answers.length, 2)
  assert.ok(answers[0].step)
  assert.equal(answers[1].step, undefined)
  assert.equal(answers[1].refs.length, 1)
  const [ref] = answers[1].refs
  assert.equal(ref.line, 4)
  assert.deepEqual(JSON.parse(data.subarray(ref.byteStart, ref.byteEnd)), notification)
  assert.equal((await inspectEvent(snapshot, answers[1])).message, text)
  const markdown = await (await conversation(snapshot, result.trajectory)).text()
  assert.ok(markdown.includes(text))
  assert.ok(!markdown.includes('private metadata'))
  assert.equal((await scanSessionCompression(snapshot)).rows[3].kind, 'assistant')
})

test('async text is searchable across chunks while ordinary completion mirrors stay hidden', async () => {
  async function* bytes() {
    for (const b of data) yield Uint8Array.of(b)
  }
  const file = new File([data], 'a.jsonl')
  const root = await inspectTrace(bytes(), { query: prompt })
  assert.deepEqual(
    root.messages.map((m) => [m.role, m.source.line]),
    [['assistant', 4]]
  )
  assert.deepEqual(
    (await inspectTrace(data, { query: 'normal' })).messages.map((m) => m.source.line),
    [3]
  )
  assert.deepEqual(await searchTrace(file, prompt), [4])
  assert.deepEqual((await searchFile({ file, mode: 'messages', query: prompt })).lines, [4])
  const index = await createTraceIndex(file)
  try {
    assert.deepEqual(index.search(prompt).lines, [4])
    assert.equal(index.search('private metadata').total, 0)
  } finally {
    index.dispose()
  }
  const pages = await Array.fromAsync(conversationPages(bytes(), 17, 1))
  assert.deepEqual(
    pages.flatMap((p) => p.messages.map((m) => [m.line, m.text])),
    [
      [3, 'normal'],
      [4, text]
    ]
  )
  assert.deepEqual(visibleMessage(JSON.stringify(notification)), { role: 'assistant', text, mirror: false })
})

test('async delivery requires the exact item type, event and text blocks, and repeated texts remain separate', async () => {
  const notMessages = [
    completed(message('hidden')),
    completed({ ...asyncItem('hidden'), type: 'UserMessage' }),
    completed({ ...asyncItem('hidden'), content: [{ type: 'Image', text: 'hidden' }] }),
    { type: 'event_msg', payload: { type: 'item_started', item: asyncItem('hidden') } },
    { type: 'response_item', payload: { type: 'item_completed', item: asyncItem('hidden') } }
  ]
  const input = encode(
    ...notMessages,
    normal(prompt),
    completed(asyncItem(prompt)),
    completed(asyncItem(prompt))
  )
  const { result } = await parseDetail(new File([input], 'same.jsonl'))
  assert.deepEqual(
    result.trajectory.filter((e) => e.kind === 'assistant').map((e) => e.refs[0].line),
    [6, 7, 8]
  )
  assert.deepEqual(
    (await inspectTrace(input)).messages.map((m) => m.source.line),
    [6, 7, 8]
  )
  assert.deepEqual(await searchTrace(input, 'hidden'), [])
  for (const row of notMessages) assert.equal(visibleMessage(JSON.stringify(row)), undefined)
})
