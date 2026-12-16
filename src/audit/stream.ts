import { bind, limit, loadModule } from '../wasm.js'
import { decodedViews } from '../input.js'
import { SessionError, type Input, type IndexRecord } from '../types.js'
import { parseBody, type RecordEnvelope, type CodexRecord } from './record-utils.js'
import { projectDetailRecord } from './projection.js'

// Browser Web IDL may reject resizable views in TextDecoder and Blob.
// Copy only a requested record in that case, never a skipped history.
function fixed(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && !bytes.buffer.resizable) return bytes as Uint8Array<ArrayBuffer>
  return new Uint8Array(bytes)
}

export type Header = IndexRecord & {
  timestamp: string | null
  payloadType: string | null
  role?: string | null
}
function needsBody(r: Pick<Header, 'type' | 'payloadType'>) {
  return (
    r.type !== 'compacted' &&
    r.type !== 'world_state' &&
    !(r.type === 'event_msg' && r.payloadType === 'item_completed') &&
    !(r.type === 'response_item' && r.payloadType === 'reasoning')
  )
}

// Consume validated headers before the input page is reused. Only the
// unfinished row may need a copy. A skipped row can exceed the body budget.
export function recordSink(
  visit: (row: RecordEnvelope) => void,
  maxRecordBytes: number,
  wanted: (header: Header) => boolean,
  mode: 'detail' | 'search' | 'full'
) {
  const max = limit(maxRecordBytes, 512 * 1024 ** 2)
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
  function consume(chunk: Uint8Array | undefined, rows?: Header[]) {
    const part = chunk ?? new Uint8Array()
    for (const row of rows ?? []) {
      const { sequence, line, byteStart, byteEnd, lineEnd, type, payloadType, timestamp } = row
      const e: RecordEnvelope = { sequence, lineEnd, sourceRef: { line, byteStart, byteEnd } }
      if (type === null) e.parseError = row.diagnostic
      else if (!wanted(row))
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
        const view = direct ? (bytes as Uint8Array<ArrayBuffer>) : fixed(bytes)
        const record =
          mode === 'full'
            ? (JSON.parse(decoder.decode(view)) as CodexRecord)
            : parseBody(view, decoder, type, payloadType)
        e.record = mode === 'detail' ? projectDetailRecord(record, bytes.length) : record
      }
      visit(e)
    }
    // Rust already located the final record. Do not scan multi-MiB JSON
    // strings backwards looking for a newline that is not there.
    const end = rows?.at(-1)?.lineEnd
    let start = 0
    if (end !== undefined) {
      used = 0
      start = end - offset
    }
    // A line with more than a CR and an optional BOM cannot be blank.
    if (used <= 4 && start < part.length && part.indexOf(10, start) !== -1) {
      used = 0
      start = part.lastIndexOf(10) + 1
    }
    if (start < part.length) add(start ? part.subarray(start) : part)
    offset += part.length
  }
  return {
    consume,
    release() {
      if (scratch.resizable) scratch.resize(0)
    }
  }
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
  const headers = bind(await loadModule({}), {}, 'headers')
  const sink = recordSink((row) => records.push(row), maxRecordBytes, needsBody, 'detail')
  try {
    for await (const bytes of decodedViews(input, { signal, onSourceBytes })) {
      // Disk-backed File slices may become unreadable after an append.
      if (snapshot && bytes.length) snapshot.push(new Blob([fixed(bytes)]))
      for (let start = 0; start < bytes.length; start += headers.capacity) {
        const page = bytes.subarray(start, start + headers.capacity)
        sink.consume(page, headers.feed(page) as Header[] | undefined)
        yield page
      }
    }
    sink.consume(undefined, headers.feed() as Header[] | undefined)
  } finally {
    sink.release()
  }
}
