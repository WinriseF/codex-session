import { limit, type DetailPage } from '../wasm.js'
import { SessionError, type IndexRecord } from '../types.js'
import type { RecordEnvelope } from './record-utils.js'
import { parseBody, parseScan } from './images.js'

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
  history?: [number, number]
  mediaRanges?: number[]
  fields?: Record<string, unknown>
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
  visit: (row: RecordEnvelope, projected?: boolean) => void,
  maxRecordBytes: number,
  wanted: (header: Header) => boolean,
  mode: 'search' | 'scan'
) {
  const max = limit(maxRecordBytes, 512 * 1024 ** 2)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let offset = 0,
    used = 0,
    omitted = 0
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
        const target =
          scratch.resizable && size > 1024 ** 2
            ? Math.min(max + 4, Math.ceil(size / 1024 ** 2) * 1024 ** 2)
            : Math.min(max + 4, Math.max(size, tail.length * 2, 4096))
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
  function consume(chunk: Uint8Array | undefined, rows?: Header[], historyPage = false) {
    // Rust has validated this whole page inside an ignored history string.
    // Keep offsets physical, even when later duplicate keys supersede it.
    if (chunk && historyPage) {
      offset += chunk.length
      omitted += chunk.length
      return
    }
    const part = chunk ?? new Uint8Array()
    for (const row of rows ?? []) {
      const { sequence, line, byteStart, byteEnd, lineEnd, type, payloadType, timestamp } = row
      const e: RecordEnvelope = { sequence, lineEnd, sourceRef: { line, byteStart, byteEnd } }
      if (row.history) e.history = row.history
      if (type === null) e.parseError = row.diagnostic
      else if (row.fields) {
        if (byteEnd - byteStart > max) throw new SessionError('RESOURCE_LIMIT')
        e.record = { type, timestamp: timestamp ?? undefined, payload: row.fields }
        visit(e, true)
        continue
      } else if (!wanted(row))
        e.record = { type, timestamp: timestamp ?? undefined, payload: { type: payloadType ?? undefined } }
      else {
        if (byteEnd - byteStart > max) throw new SessionError('RESOURCE_LIMIT')
        let bytes
        if (byteStart >= offset) bytes = part.subarray(byteStart - offset, byteEnd - offset)
        else {
          const start = byteStart - offset + used + omitted
          if (start < 0 || used > max + 4) throw new SessionError('RESOURCE_LIMIT')
          if (byteEnd > offset) add(part.subarray(0, byteEnd - offset))
          bytes = tail.subarray(start, start + byteEnd - byteStart - omitted)
        }
        const view = direct ? (bytes as Uint8Array<ArrayBuffer>) : fixed(bytes)
        e.record =
          mode === 'scan'
            ? parseScan(view, decoder, e, type, payloadType, row.mediaRanges)
            : parseBody(view, decoder, type, payloadType)
      }
      visit(e)
    }
    // Rust already located the final record. Do not scan multi-MiB JSON
    // strings backwards looking for a newline that is not there.
    const end = rows?.at(-1)?.lineEnd
    let start = 0
    if (end !== undefined) {
      used = omitted = 0
      start = end - offset
    }
    // A line with more than a CR and an optional BOM cannot be blank.
    if (!omitted && used <= 4 && start < part.length && part.indexOf(10, start) !== -1) {
      used = 0
      start = part.lastIndexOf(10) + 1
    }
    if (start < part.length) add(start ? part.subarray(start) : part)
    offset += part.length
  }
  return {
    consume,
    release() {
      if (scratch.resizable && scratch.byteLength) scratch.resize(0)
    }
  }
}

/** @internal Consume private detail pages before the next WASM call. */
export function detailSink(
  visit: (row: RecordEnvelope, projected?: boolean) => void,
  maxRecordBytes = 64 * 1024 ** 2,
  snapshot?: Blob[]
) {
  const sink = recordSink(visit, maxRecordBytes, needsBody, 'search')
  const consume: DetailPage = (page, rows, historyPage) => {
    if (snapshot && page) snapshot.push(new Blob([fixed(page)]))
    if (!rows.length) sink.consume(page, undefined, historyPage)
    else
      sink.consume(
        page,
        rows.map(({ source, kind, timestamp, diagnostic, payload, sub, fields }) => ({
          fields,
          ...source,
          type: kind,
          timestamp: timestamp ?? null,
          diagnostic,
          payloadType: payload?.type ?? sub ?? null
        }))
      )
    if (!page) sink.release()
  }
  return { consume, release: sink.release }
}
