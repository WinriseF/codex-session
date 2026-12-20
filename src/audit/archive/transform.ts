import { auditEngine, smallEngine } from '../core.js'
import { readBytes, readChunks, sliceOf } from '../../input.js'
import type { ArchiveEdit } from '../../contracts.js'
import type { CodexRecord } from '../record-utils.js'
import type { SessionCompressionRecord as Entry, SessionCompressionRuleId as Rule } from '../types.js'
import { defaults, type OutputOptions } from './rules.js'

type RecordOptions = {
  rules?: Rule[]
  options?: OutputOptions
  keep?: number[]
  previewIndex?: number
  collect?: (value: string) => void
}
type Summary = import('../../contracts.js').ArchiveTransform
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

/** @internal Never retain a shared engine across an asynchronous source read. */
export async function rewriteRecord(
  source: Blob,
  row: Entry,
  rules: Rule[],
  options: OutputOptions,
  keep?: number[],
  signal?: AbortSignal
) {
  const settings = { records: { options: { rules, options, keep, fields: row.fields } } }
  if (row.mediaBytes >= 65536) {
    const reader = auditEngine()
    reader.audit(settings)
    for await (const page of readChunks(source, signal, 'reuse')) reader.record('editPart', page)
    signal?.throwIfAborted()
    const edit = reader.audit<ArchiveEdit>({ records: 'finishEdit' })
    if (edit === 'unchanged') return
    if (edit !== 'retry')
      return new Blob(
        edit.parts.map((p) =>
          typeof p === 'string' ? p : sliceOf(source, { byteStart: p[0], byteEnd: p[1] })
        )
      )
  }
  const bytes = await readBytes(source, signal)
  signal?.throwIfAborted()
  const reader = engine(bytes.length)
  reader.audit(settings)
  const text = reader.record<string | undefined>('edit', bytes)
  return text === undefined ? undefined : new Blob([text])
}
