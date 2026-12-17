// Adapted from the MIT reference. See vendor/README.md.
import { mediaText } from './core.js'
import type { SourceRef } from './types.js'
export type CodexRecord = { type: string; timestamp?: string; payload?: unknown; [key: string]: unknown }
export type UnknownRecord = Record<string, unknown>

export type ScanImages = Map<string, { type: string; bytes: number }>

export type RecordEnvelope = {
  scanImages?: ScanImages
  lineEnd?: number
  sequence: number
  sourceRef: SourceRef
  record?: CodexRecord
  parseError?: string
}

export function isObject(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asObject(value: unknown): UnknownRecord | undefined {
  return isObject(value) ? value : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function parseJsonObject(value: unknown): UnknownRecord | undefined {
  if (isObject(value)) return value
  if (typeof value !== 'string') return
  try {
    return asObject(JSON.parse(value))
  } catch {
    return
  }
}

export function extractText(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value))
    return value
      .map((item) => extractText(item, depth + 1))
      .filter(Boolean)
      .join('\n')
  if (!isObject(value)) return ''

  for (const key of ['text', 'message', 'content', 'output']) {
    if (key in value) {
      const text = extractText(value[key], depth + 1)
      if (text) return text
    }
  }
  return ''
}

export function recordPayload(record: CodexRecord): UnknownRecord {
  return asObject(record.payload) ?? {}
}

export function messageAttachmentCount(payload: UnknownRecord) {
  const blocks = Array.isArray(payload.content)
    ? payload.content.filter((item) => /image|file/.test(String(asObject(item)?.type))).length
    : 0
  return (
    blocks +
    [payload.images, payload.local_images].reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)
  )
}

// Keep the turn boundaries sent to the trajectory and compaction scans identical.
export function turnBoundary(recordType: string | undefined, payloadType: unknown) {
  if (recordType === 'turn_context') return 'context'
  if (recordType !== 'event_msg') return
  if (payloadType === 'task_started') return 'start'
  if (payloadType === 'task_complete') return 'end'
  if (payloadType === 'turn_aborted') return 'abort'
}

// Only used after Rust has validated the full row. Avoid decoding large image
// strings for the text projection. Never modify the snapshot or a raw read.
const imageKey = new TextEncoder().encode('"image_url"')
const dataPrefix = new TextEncoder().encode('data:image/')
function matches(bytes: Uint8Array, start: number, pattern: Uint8Array) {
  for (let i = 0; i < pattern.length; i++) if (bytes[start + i] !== pattern[i]) return false
  return true
}
// A scan can account for complete ASCII image URLs without including their
// contents in the JSON string. Only shorten the unambiguous common form.
// Escapes, mixed content and other MIME syntax still use the full transform.
const imageHeader = /^data:(image\/[\w.+-]{1,64});base64,$/
function compactImages(bytes: Uint8Array, decoder: TextDecoder, images?: ScanImages) {
  let begin = 0,
    text = ''
  for (let i = bytes.indexOf(34); i >= 0; i = bytes.indexOf(34, i + 1)) {
    if (bytes[i + 1] !== 105 || bytes[i - 1] === 92 || !matches(bytes, i, imageKey)) continue
    let p = i + imageKey.length
    while (bytes[p] <= 32) p++
    if (bytes[p++] !== 58) continue
    while (bytes[p] <= 32) p++
    if (bytes[p++] !== 34 || !matches(bytes, p, dataPrefix)) continue
    const end = bytes.indexOf(34, p)
    if (end < 0 || bytes[end - 1] === 92) continue
    if (end - p >= 4096) {
      if (images) {
        const comma = bytes.subarray(p, p + 96).indexOf(44)
        const match = comma < 0 ? null : imageHeader.exec(decoder.decode(bytes.subarray(p, p + comma + 1)))
        if (!match || !mediaText(bytes.subarray(p + comma + 1, end))) {
          i = end
          continue
        }
        // A valid JSON string can contain NUL only via this escape. Fall
        // back on any possible collision, including in later fragments.
        const prefix = decoder.decode(bytes.subarray(begin, p))
        if (prefix.includes('\\u0000')) return
        text += prefix + '\\u0000' + images.size
        images.set('\0' + images.size, { type: match[1], bytes: end - p })
      } else text += decoder.decode(bytes.subarray(begin, p))
      begin = end
    }
    i = end
  }
  if (!begin) return
  const tail = decoder.decode(bytes.subarray(begin))
  if (images && tail.includes('\\u0000')) return
  return text + tail
}

/** @internal Read only for rule accounting. Export and inspection use the original byte ranges. */
export function parseScan(
  bytes: Uint8Array<ArrayBuffer>,
  decoder: TextDecoder,
  row: RecordEnvelope,
  kind: string
) {
  if (kind === 'compacted' && bytes.length >= 65536) {
    const images: ScanImages = new Map()
    const small = compactImages(bytes, decoder, images)
    if (small !== undefined) {
      const record = JSON.parse(small) as CodexRecord
      // Context previews may display arbitrary fields verbatim.
      if (recordPayload(record).type !== 'thread_settings_applied') {
        row.scanImages = images
        return record
      }
    }
  }
  return JSON.parse(decoder.decode(bytes)) as CodexRecord
}

/** @internal Decode a Rust-validated row for a display projection. */
export function parseBody(
  bytes: Uint8Array<ArrayBuffer>,
  decoder: TextDecoder,
  kind?: string | null,
  sub?: string | null
) {
  if (bytes.length >= 65536 && kind === 'response_item' && (sub === 'message' || sub?.endsWith('_output'))) {
    const small = compactImages(bytes, decoder)
    if (small !== undefined) {
      const record = JSON.parse(small) as CodexRecord
      if (sub === 'message') return record
      // Non-image result blocks may be displayed as verbatim JSON. Fall back
      // to the full body unless every block has an independent display field.
      const p = recordPayload(record)
      const blocks = p.output ?? p.result
      if (
        Array.isArray(blocks) &&
        blocks.every(
          (b) =>
            b?.type === 'input_image' ||
            b?.type === 'image' ||
            typeof b?.text === 'string' ||
            typeof b !== 'object'
        )
      )
        return record
    }
  }
  return JSON.parse(decoder.decode(bytes)) as CodexRecord
}
