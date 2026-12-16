import { bind, limit, loadModule } from '../wasm.js'
import { decodedViews } from '../input.js'
import { SessionError, type Input, type IndexRecord } from '../types.js'
import type { RecordEnvelope, CodexRecord } from './record-utils.js'
import { projectDetailRecord } from './projection.js'

// Browser Web IDL may reject resizable views in TextDecoder and Blob.
// Copy only a requested record in that case, never a skipped history.
function fixed(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && !bytes.buffer.resizable) return bytes as Uint8Array<ArrayBuffer>
  return new Uint8Array(bytes)
}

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
  // One growable allocation across row boundaries. Release its committed
  // pages before constructing the tool graph, even if the GC is not due.
  const scratch = new ArrayBuffer(0, { maxByteLength: max + 4 })
  let tail = new Uint8Array(scratch)
  let direct = true
  try {
    decoder.decode(tail)
  } catch {
    direct = false
  }
  function add(bytes: Uint8Array) {
    const size = used + bytes.length
    if (size <= max + 4) {
      if (size > tail.length) {
        const target = Math.min(max + 4, Math.max(size, tail.length * 2, 4096))
        if (scratch.resizable) scratch.resize(target)
        else {
          const next = new Uint8Array(target)
          next.set(tail)
          tail = next
        }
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
        e.record = projectDetailRecord(
          JSON.parse(decoder.decode(direct ? bytes : fixed(bytes))) as CodexRecord,
          bytes.length
        )
      }
      records.push(e)
    }
    const last = part.lastIndexOf(10)
    if (last >= 0) used = 0
    if (part.length > last + 1) add(part.subarray(last + 1))
    offset += part.length
  }
  try {
    for await (const bytes of decodedViews(input, { signal, onSourceBytes })) {
      // Disk-backed File slices may become unreadable after an append.
      if (snapshot && bytes.length) snapshot.push(new Blob([fixed(bytes)]))
      for (let start = 0; start < bytes.length; start += headers.capacity) {
        const page = bytes.subarray(start, start + headers.capacity)
        consume(page)
        yield page
      }
    }
    consume()
  } finally {
    if (scratch.resizable) scratch.resize(0)
  }
}
