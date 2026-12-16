import { bind, limit, loadModule } from '../wasm.js'
import { decodeInput } from '../input.js'
import { SessionError, type Input, type IndexRecord } from '../types.js'
import type { RecordEnvelope, CodexRecord } from './record-utils.js'
import { projectDetailRecord } from './projection.js'

type Header = IndexRecord & { timestamp: string | null; payloadType: string | null }
function needsBody(r: Pick<Header, 'type' | 'payloadType'>) {
  return (
    r.type !== 'compacted' &&
    r.type !== 'world_state' &&
    !(r.type === 'response_item' && r.payloadType === 'reasoning')
  )
}

// Share a single decoded stream with the timeline. The Rust header reader
// owns validation and positions. Buffer at most one unfinished JSONL row.
// Once over budget, a skipped history or reasoning row can still be indexed.
export async function* detailChunks(
  input: Input,
  records: RecordEnvelope[],
  onSourceBytes: (n: number) => void,
  signal?: AbortSignal,
  maxRecordBytes = 64 * 1024 ** 2,
  snapshot?: Blob[]
) {
  const max = limit(maxRecordBytes, 512 * 1024 ** 2)
  const headers = bind(await loadModule({}), {}, 'headers')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let offset = 0,
    used = 0
  let tail = new Uint8Array()
  function add(bytes: Uint8Array) {
    const size = used + bytes.length
    if (size <= max + 4) {
      if (size > tail.length) {
        const buf = new Uint8Array(Math.min(max + 4, Math.max(size, tail.length * 2, 4096)))
        buf.set(tail)
        tail = buf
      }
      tail.set(bytes, used)
    }
    used = size
  }
  function consume(chunk?: Uint8Array) {
    const part = chunk ?? new Uint8Array()
    const rows = headers.feed(chunk) as Header[] | undefined
    for (const row of rows ?? []) {
      const { sequence, line, byteStart, byteEnd, lineEnd, type, payloadType, timestamp } = row
      const e: RecordEnvelope = { sequence, lineEnd, sourceRef: { line, byteStart, byteEnd } }
      if (type === null) e.parseError = row.diagnostic
      else if (!needsBody(row))
        e.record = { type, timestamp: timestamp ?? undefined, payload: { type: payloadType ?? undefined } }
      else {
        if (byteEnd - byteStart > max) throw new SessionError('RESOURCE_LIMIT')
        let bytes
        if (byteStart >= offset) bytes = part.subarray(byteStart - offset, byteEnd - offset)
        else {
          const start = byteStart - offset + used
          if (start < 0 || used > max + 4) throw new SessionError('RESOURCE_LIMIT')
          if (byteEnd > offset) add(part.subarray(0, byteEnd - offset))
          bytes = tail.subarray(start, start + byteEnd - byteStart)
        }
        e.record = projectDetailRecord(JSON.parse(decoder.decode(bytes)) as CodexRecord, bytes.length)
      }
      records.push(e)
    }
    const last = part.lastIndexOf(10)
    if (last >= 0) used = 0
    if (part.length > last + 1) add(part.subarray(last + 1))
    offset += part.length
  }
  for await (const bytes of decodeInput(input, { signal, onSourceBytes })) {
    // Disk-backed File slices may become unreadable after an append.
    if (snapshot && bytes.length) snapshot.push(new Blob([bytes]))
    for (let start = 0; start < bytes.length; start += headers.capacity) {
      const page = bytes.subarray(start, start + headers.capacity)
      consume(page)
      yield page
    }
  }
  consume()
}
