import { mediaText } from './core.js'
import { type ScanImages } from './record-utils.js'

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
function* imageRanges(bytes: Uint8Array) {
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
export function projectImages(bytes: Uint8Array<ArrayBuffer>, decoder: TextDecoder) {
  const images: ScanImages = new Map()
  let begin = 0,
    text = ''
  for (const [p, end] of imageRanges(bytes)) {
    const comma = bytes.subarray(p, p + 96).indexOf(44)
    const match = comma < 0 ? null : imageHeader.exec(decoder.decode(bytes.subarray(p, p + comma + 1)))
    if (!match || !mediaText(bytes.subarray(p + comma + 1, end))) continue
    // A valid JSON string can contain NUL only via this escape. Fall
    // back on any possible collision, including in later fragments.
    const prefix = decoder.decode(bytes.subarray(begin, p))
    if (prefix.includes('\\u0000')) return
    text += prefix + '\\u0000' + images.size
    images.set('\0' + images.size, { type: match[1], start: p, bytes: end - p })
    begin = end
  }
  if (!begin) return
  const tail = decoder.decode(bytes.subarray(begin))
  if (tail.includes('\\u0000')) return
  return { small: text + tail, images }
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
