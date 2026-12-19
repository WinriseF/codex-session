// The same visible roles as collection search. Never include tool calls,
// hidden reasoning, instructions, attachments or compaction history.
export function visibleMessage(text: string) {
  const { type, payload: p } = JSON.parse(text)
  let role: 'user' | 'assistant'
  let value: unknown
  if (type === 'event_msg' && (p?.type === 'user_message' || p?.type === 'agent_message')) {
    role = p.type === 'user_message' ? 'user' : 'assistant'
    value = p.message
  } else if (
    type === 'response_item' &&
    p?.type === 'message' &&
    (p.role === 'user' || p.role === 'assistant')
  ) {
    role = p.role
    value = p.content
  } else return
  const body =
    typeof value === 'string'
      ? value
      : Array.isArray(value)
        ? value
            .flatMap((block) => {
              if (typeof block === 'string') return [block]
              if (
                typeof block?.text === 'string' &&
                [undefined, 'text', 'input_text', 'output_text'].includes(block.type)
              )
                return [block.text]
              return []
            })
            .join('\n')
        : ''
  if (body) return { role, text: body, mirror: type === 'event_msg' }
}

export type ConversationMessage = { line: number; role: 'user' | 'assistant'; text: string }
export type ConversationPage = {
  messages: ConversationMessage[]
  through: number
  skipped: number
  end: boolean
}
const recordLimit = 512 * 1024
const excerptLimit = 2048

// Stop at a message count OR a byte budget. Preserve the byte cursor across
// page requests, including in the middle of a multi-byte character or giant row.
export async function* conversationPages(
  chunks: AsyncIterable<Uint8Array>,
  pageBytes = 4 * 1024 ** 2,
  pageSize = 12
): AsyncGenerator<ConversationPage> {
  if (!Number.isSafeInteger(pageBytes) || pageBytes < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1)
    throw new RangeError('Invalid page limits')
  const decoder = new TextDecoder()
  let line = 0,
    used = 0,
    bytes = 0,
    skipped = 0,
    body = ''
  let messages: ConversationMessage[] = []
  let previous: ReturnType<typeof visibleMessage>
  function finish() {
    line++
    body += decoder.decode()
    try {
      if (bytes > recordLimit) {
        skipped++
        return
      }
      if (!body.includes('message')) return
      const item = visibleMessage(body)
      if (!item) return
      if (
        previous &&
        previous.mirror !== item.mirror &&
        previous.role === item.role &&
        previous.text === item.text
      ) {
        previous = undefined
        return
      }
      previous = item
      const text = item.text.length > excerptLimit ? item.text.slice(0, excerptLimit) + '…' : item.text
      messages.push({ line, role: item.role, text })
    } catch {
      skipped++
    } finally {
      body = ''
      bytes = 0
    }
  }
  for await (const chunk of chunks) {
    let start = 0
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start)
      const limit = Math.min(chunk.length, start + pageBytes - used)
      const complete = lf >= 0 && lf < limit
      const end = complete ? lf : limit
      bytes += end - start
      if (bytes <= recordLimit) body += decoder.decode(chunk.subarray(start, end), { stream: true })
      else body = ''
      if (complete) finish()
      const next = complete ? end + 1 : end
      used += next - start
      start = next
      if (messages.length >= pageSize || used >= pageBytes) {
        yield { messages, through: line, skipped, end: false }
        messages = []
        used = skipped = 0
      }
    }
  }
  if (bytes) finish()
  yield { messages, through: line, skipped, end: true }
}
