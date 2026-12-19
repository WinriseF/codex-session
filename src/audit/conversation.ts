import { bind, loadModule } from '../wasm.js'

export type ConversationMessage = { line: number; role: 'user' | 'assistant'; text: string }
export type ConversationPage = {
  messages: ConversationMessage[]
  through: number
  skipped: number
  end: boolean
}
// Stop at a message count OR a byte budget. Preserve the byte cursor across
// page requests, including in the middle of a multi-byte character or giant row.
export async function* conversationPages(
  chunks: AsyncIterable<Uint8Array>,
  pageBytes = 4 * 1024 ** 2,
  pageSize = 12
): AsyncGenerator<ConversationPage> {
  if (!Number.isSafeInteger(pageBytes) || pageBytes < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1)
    throw new RangeError('Invalid page limits')
  const reader = bind(await loadModule({}), {}, 'database')
  reader.audit({ conversation: [pageBytes, pageSize] })
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length;) {
      const part = chunk.subarray(start, start + reader.capacity)
      const result = reader.conversation(part)
      start += result ? result[0] : part.length
      if (result) yield result[1]
    }
  }
  yield reader.conversation()![1]
}
