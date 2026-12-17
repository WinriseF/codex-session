// Adapted from the MIT reference. See vendor/README.md.
import {
  isRawNumber,
  asObject,
  asString,
  recordPayload,
  type CodexRecord,
  type ScanImages
} from '../record-utils.js'
import type {
  SessionCompressionRecord as Entry,
  SessionCompressionRuleId as Rule,
  ArchiveMedia
} from '../types.js'
import { defaults, type OutputOptions } from './rules.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
export const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length
const dataUri = /data:((?:image|audio|video)\/[\w.+-]+)(?:;[\w=.-]+)*;base64,[A-Za-z0-9+/=]+/gi
export function withoutInlineMedia(text: string) {
  return text.replace(dataUri, (_, type: string) => '[内嵌媒体 ' + type + ']')
}
const secrets =
  /(?:\b(?:sk-(?:proj-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[\w.~-]{16,})/gi
const hasSecret = new RegExp(secrets.source, 'i')
const sensitiveKey = /^(?:api[_-]?key|access[_-]?token|password|secret|authorization)$/i
const outputFields = new Set([
  'text',
  'output',
  'stdout',
  'stderr',
  'aggregated_output',
  'result',
  'content',
  'message',
  'data'
])
function truncate(text: string, bytes: Uint8Array, options: OutputOptions) {
  if (bytes.length <= options.threshold) return text
  let end = options.head,
    start = bytes.length - options.tail
  if (end >= start) return text
  while (end > 0 && (bytes[end] & 192) === 128) end--
  while (start < bytes.length && (bytes[start] & 192) === 128) start++
  const marker = '\n…[已省略 ' + (start - end) + ' 字节]…\n'
  if (end + bytes.length - start + encoder.encode(marker).length >= bytes.length) return text
  return decoder.decode(bytes.subarray(0, end)) + marker + decoder.decode(bytes.subarray(start))
}

function rawImageMime(parent: Record<string, unknown>, key: string, value: string) {
  const generated =
    (parent.type === 'image_generation_end' || parent.type === 'image_generation_call') && key === 'result'
  const mime = asString(parent.mimeType ?? parent.mime_type ?? parent.media_type)
  const imageData = ['data', 'b64_json', 'image_base64', 'base64', 'images', 'image_url', 'image'].includes(
    key
  )
  if (!generated && !imageData) return
  const known = value.startsWith('iVBORw0KGgo')
    ? 'image/png'
    : value.startsWith('/9j/')
      ? 'image/jpeg'
      : /^UklGR.{6}XRUJQ/.test(value)
        ? 'image/webp'
        : value.startsWith('R0lGOD')
          ? 'image/gif'
          : undefined
  const declared = mime?.startsWith('image/') ? mime : undefined
  if (!known && !declared && !generated && key !== 'b64_json' && key !== 'image_base64') return
  if (value.length && /^[a-z0-9+/]+=*$/i.test(value)) return known ?? declared ?? 'image/unknown'
}

type RecordOptions = {
  rules?: Rule[]
  options?: OutputOptions
  keep?: number[]
  previewIndex?: number
  collect?: (value: string) => void
}

// Traversal order is shared by the scan, media picker and export. Remove fields only after visiting them.
export function processRecord(record: CodexRecord, options: RecordOptions = {}) {
  return transform(record, options)
}

// The scan only needs counts and byte lengths. Exact ASCII media strings
// serialize unchanged between quotes. Count them without copying them through
// JSON.stringify and TextEncoder a second time.
export function scanRecord(record: CodexRecord, images?: ScanImages) {
  let omitted = 0
  const result = transform(
    record,
    {},
    (bytes) => {
      omitted += bytes
    },
    images
  )
  const history = result.next.replacement_history
  const historyBytes =
    record.type === 'compacted' && history !== undefined ? jsonBytes(history) + omitted : undefined
  return { ...result, historyBytes }
}

function transform(
  record: CodexRecord,
  { rules = [], options = defaults, keep, previewIndex, collect }: RecordOptions,
  countHistory?: (bytes: number) => void,
  images?: ScanImages
) {
  const payload = recordPayload(record)
  const media: ArchiveMedia[] = []
  const retained = keep?.length ? new Set(keep) : undefined
  let mediaBytes = 0,
    longest = 0,
    sensitive = false
  let preview: string | undefined
  let history = false
  let metadataHasMedia = false
  function attachment(value: string, type: string, whole = true, bytes = value.length) {
    collect?.(value)
    const index = media.length
    media.push({ type: type.toLowerCase(), bytes, history })
    mediaBytes += bytes
    if (history && whole && countHistory) {
      countHistory(bytes)
      return ''
    }
    if (
      index === previewIndex &&
      /^image\/(png|jpeg|gif|webp|avif)$/i.test(type) &&
      bytes <= 16 * 1024 * 1024
    )
      preview = /^data:/i.test(value) ? value : 'data:' + type + ';base64,' + value
    return rules.includes('inline-media') && !retained?.has(index)
      ? '[内嵌媒体已裁剪：' + type + '，原始 ' + bytes + ' 字节]'
      : value
  }
  function walk(value: unknown, key: string, parent: Record<string, unknown>, output: boolean): unknown {
    if (typeof value === 'string') {
      const image = images && value[0] === '\0' && images.get(value)
      if (image) return attachment(value, image.type, true, image.bytes)
      const mime = rawImageMime(parent, key, value)
      if (mime) return attachment(value, mime)
      function redact(part: string) {
        const keyed = !!part && sensitiveKey.test(key)
        if (!rules.includes('redact')) {
          // Only the existence of a change matters during a scan. Once found,
          // avoid searching subsequent strings or constructing redacted copies.
          sensitive ||= keyed ? part !== '[已隐藏]' : part.length >= 20 && hasSecret.test(part)
          return part
        }
        const safe = keyed ? '[已隐藏]' : part.replace(secrets, '[已隐藏]')
        if (safe !== part) sensitive = true
        return safe
      }
      // Never mask or truncate bytes inside an attachment, even in a mixed text field.
      let cursor = 0,
        prefix = ''
      if (/data:/i.test(value))
        for (const match of value.matchAll(dataUri)) {
          if (match[0].length === value.length) return attachment(value, match[1])
          prefix += redact(value.slice(cursor, match.index)) + attachment(match[0], match[1], false)
          cursor = match.index + match[0].length
        }
      if (cursor) return prefix + redact(value.slice(cursor))
      const text = redact(value)
      if (output && outputFields.has(key)) {
        const bytes = encoder.encode(text)
        longest = Math.max(longest, bytes.length)
        if (rules.includes('tool-outputs')) return truncate(text, bytes, options)
      }
      return text
    }
    // Only replacement_history needs a second tree for exact JSON sizing.
    const countOnly = countHistory && !history
    if (Array.isArray(value)) {
      if (!countOnly) return value.map((item) => walk(item, key, parent, output))
      for (const item of value) walk(item, key, parent, output)
      return
    }
    const obj = asObject(value)
    if (!obj || isRawNumber(obj)) return value
    const copy: Record<string, unknown> | undefined = countOnly ? undefined : Object.create(null)
    for (const [name, item] of Object.entries(obj)) {
      const isOutput =
        output &&
        ![
          'changes',
          'patch',
          'diff',
          'arguments',
          'input',
          'invocation',
          'metadata',
          'replacement_history'
        ].includes(name)
      const child = walk(item, name, obj, isOutput)
      if (copy) copy[name] = child
    }
    return copy
  }
  const type = String(payload.type)
  const tool =
    (record.type === 'response_item' && type.endsWith('_output')) ||
    (record.type === 'event_msg' && ['exec_command_end', 'mcp_tool_call_end'].includes(type))
  const next: Record<string, unknown> = countHistory ? Object.create(null) : { ...payload }
  for (const [key, value] of Object.entries(payload)) {
    history = record.type === 'compacted' && key === 'replacement_history'
    const before = media.length
    const child = walk(value, key, payload, tool && outputFields.has(key))
    if (!countHistory || history) next[key] = child
    if (key === 'internal_chat_message_metadata_passthrough') metadataHasMedia = media.length > before
  }
  return { next, media, mediaBytes, longest, sensitive, preview, metadataHasMedia }
}

export function rewriteRecord(
  record: CodexRecord,
  row: Entry,
  rules: Rule[],
  options: OutputOptions,
  keep?: number[],
  images?: ScanImages
) {
  const payload = rules.some((r) => ['inline-media', 'tool-outputs', 'redact'].includes(r))
    ? transform(record, { rules, options, keep }, undefined, images).next
    : { ...recordPayload(record) }
  if (rules.includes('compaction-history')) delete payload.replacement_history
  if (rules.includes('event-messages')) delete payload.message
  if (rules.includes('runtime-context')) for (const key of row.fields ?? []) delete payload[key]
  if (rules.includes('rate-limits')) delete payload.rate_limits
  if (rules.includes('internal-metadata')) delete payload.internal_chat_message_metadata_passthrough
  return { ...record, payload }
}
