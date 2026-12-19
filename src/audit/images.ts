import { mediaText } from './core.js'
import {
  parseCompactionRecord,
  recordPayload,
  type CodexRecord,
  type RecordEnvelope,
  type ScanImages
} from './record-utils.js'

// All offsets are local to one source row. Display projections can drop
// hidden images. Editing and rule accounting must preserve their ranges.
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
// A scan already knows string boundaries from Rust. Verify the key
// backwards from the opening quote without searching across the image.
function* imageRanges(bytes: Uint8Array, ranges?: number[]) {
  if (ranges) {
    for (let i = 0; i < ranges.length; i += 2) {
      const p = ranges[i]
      if (!matches(bytes, p, dataPrefix)) continue
      let k = p - 2
      while (bytes[k] <= 32) k--
      if (bytes[k--] !== 58) continue
      while (bytes[k] <= 32) k--
      const key = k + 1 - imageKey.length
      if (bytes[key - 1] !== 92 && matches(bytes, key, imageKey)) yield [p, ranges[i + 1]]
    }
    return
  }
  for (let i = bytes.indexOf(34); i >= 0; i = bytes.indexOf(34, i + 1)) {
    if (bytes[i + 1] !== 105 || bytes[i - 1] === 92 || !matches(bytes, i, imageKey)) continue
    let p = i + imageKey.length
    while (bytes[p] <= 32) p++
    if (bytes[p++] !== 58) continue
    while (bytes[p] <= 32) p++
    if (bytes[p++] !== 34 || !matches(bytes, p, dataPrefix)) continue
    const end = bytes.indexOf(34, p)
    if (end < 0 || bytes[end - 1] === 92) continue
    if (end - p >= 4096) yield [p, end]
    i = end
  }
}
export function compactImages(
  bytes: Uint8Array,
  decoder: TextDecoder,
  images?: ScanImages,
  ranges?: number[]
) {
  let begin = 0,
    text = ''
  for (const [p, end] of imageRanges(bytes, ranges)) {
    if (images) {
      const comma = bytes.subarray(p, p + 96).indexOf(44)
      const match = comma < 0 ? null : imageHeader.exec(decoder.decode(bytes.subarray(p, p + comma + 1)))
      if (!match || !mediaText(bytes.subarray(p + comma + 1, ranges ? p + 96 : end))) continue
      // A valid JSON string can contain NUL only via this escape. Fall
      // back on any possible collision, including in later fragments.
      const prefix = decoder.decode(bytes.subarray(begin, p))
      if (prefix.includes('\\u0000')) return
      text += prefix + '\\u0000' + images.size
      images.set('\0' + images.size, { type: match[1], start: p, bytes: end - p })
    } else text += decoder.decode(bytes.subarray(begin, p))
    begin = end
  }
  if (!begin) return
  const tail = decoder.decode(bytes.subarray(begin))
  if (images && tail.includes('\\u0000')) return
  return text + tail
}

/** @internal Each image has its own reference, including duplicate JSON keys. */
export function projectImages(bytes: Uint8Array<ArrayBuffer>, decoder: TextDecoder, ranges?: number[]) {
  const images: ScanImages = new Map()
  const small = compactImages(bytes, decoder, images, ranges)
  if (small !== undefined) return { record: parseCompactionRecord(small), images }
}

// Only complete unescaped ASCII URLs are projected. JSON.stringify leaves
// their bytes untouched, so keep the original ranges between the quotes.
export function withImages(source: Blob, json: string, images: ScanImages) {
  let cursor = 0
  const parts: BlobPart[] = []
  for (const match of json.matchAll(/"\\u0000(\d+)"/g)) {
    const image = images.get('\0' + match[1])
    if (!image) throw new Error('Missing inline image range')
    parts.push(json.slice(cursor, match.index + 1), source.slice(image.start, image.start + image.bytes))
    cursor = match.index + match[0].length - 1
  }
  parts.push(json.slice(cursor))
  return new Blob(parts)
}

/** @internal Only use this projection for rule accounting and previews. */
export function parseScan(
  bytes: Uint8Array<ArrayBuffer>,
  decoder: TextDecoder,
  row: RecordEnvelope,
  kind: string,
  sub: string | null,
  ranges?: number[]
) {
  if (
    ranges &&
    bytes.length >= 65536 &&
    (kind === 'compacted' || (kind === 'response_item' && (sub === 'message' || sub?.endsWith('_output'))))
  ) {
    const projected = projectImages(bytes, decoder, ranges)
    if (projected) {
      const { record, images } = projected
      const p = recordPayload(record)
      // Duplicate developer records and context fields require the full JSON.
      if (p.type !== 'thread_settings_applied' && !(p.type === 'message' && p.role === 'developer')) {
        row.scanImages = images
        return record
      }
    }
  }
  return parseCompactionRecord(decoder.decode(bytes))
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
