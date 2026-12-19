import { auditEngine, smallEngine } from '../core.js'
import type { CodexRecord, ScanImages } from '../record-utils.js'
import type {
  SessionCompressionRecord as Entry,
  SessionCompressionRuleId as Rule,
  ArchiveMedia
} from '../types.js'
import { defaults, type OutputOptions } from './rules.js'

type RecordOptions = {
  rules?: Rule[]
  options?: OutputOptions
  keep?: number[]
  previewIndex?: number
  collect?: (value: string) => void
}
type Summary = {
  media: ArchiveMedia[]
  mediaBytes: number
  longest: number
  sensitive: boolean
  preview?: string
  metadataHasMedia: boolean
  collected?: string[]
}
function engine(size: number) {
  return size > 16384 ? auditEngine() : smallEngine
}

export function withoutInlineMedia(text: string) {
  return engine(text.length).record<string>('withoutMedia', text)
}

// Keep the original public shape. Nested data dictionaries have no
// prototype, even for records containing a literal "__proto__" property.
function dictionaries(value: unknown) {
  if (!value || typeof value !== 'object') return
  if (!Array.isArray(value)) Object.setPrototypeOf(value, null)
  for (const child of Object.values(value)) dictionaries(child)
}

export function processRecord(
  record: CodexRecord,
  { rules = [], options = defaults, keep, previewIndex, collect }: RecordOptions = {}
) {
  const source = JSON.stringify(record)
  const reader = engine(source.length)
  reader.audit({ records: { options: { rules, options, keep, previewIndex, collect: !!collect } } })
  const [next, report] = reader.record<[Record<string, unknown>, Summary]>('process', source)
  for (const child of Object.values(next)) dictionaries(child)
  if (collect) for (const value of report.collected ?? []) collect(value)
  const { media, mediaBytes, longest, sensitive, preview, metadataHasMedia } = report
  return { next, media, mediaBytes, longest, sensitive, preview: preview ?? undefined, metadataHasMedia }
}

/** @internal Byte ranges still belong to the immutable source Blob. */
export function imageMetadata(images?: ScanImages) {
  return images && Array.from(images.values(), (v) => [v.type, v.bytes])
}

/** @internal The result is already serialized, including original number tokens. */
export function rewriteRecord(
  source: Uint8Array | string,
  row: Entry,
  rules: Rule[],
  options: OutputOptions,
  keep?: number[],
  images?: ScanImages
) {
  const reader = engine(source.length)
  reader.audit({
    records: { options: { rules, options, keep, fields: row.fields, images: imageMetadata(images) } }
  })
  return reader.record<string | undefined>('edit', source)
}
