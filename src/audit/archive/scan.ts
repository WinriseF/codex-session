// Adapted from the MIT reference. See vendor/README.md.
import { auditEngine } from '../core.js'
import { visitJsonlFile } from '../jsonl-reader.js'
import { projectImages } from '../images.js'
import type {
  SessionCompressionRecord as Entry,
  SessionCompressionRuleId as Rule,
  SessionCompressionRuleStat,
  SessionCompressionScan
} from '../types.js'
import { defaults, rules } from './rules.js'
import { imageMetadata } from './transform.js'

export type Progress = Parameters<typeof visitJsonlFile>[2]

type RuleStats = Partial<Record<Rule, Omit<SessionCompressionRuleStat, 'id'>>>
// Bind byte ranges to the original immutable File and row only. A cloned
// scan or a different File transparently falls back to the full record.
type Range = { start: number; end: number; interior: [number, number] }
const histories = new WeakMap<File, WeakMap<Entry, Range>>()

/** @internal */
export function historyRange(file: File, row: Entry) {
  const range = histories.get(file)?.get(row)
  if (range && range.start === row.ref.byteStart && range.end === row.ref.byteEnd) return range.interior
}

export async function scanSessionCompression(
  file: File,
  progress?: Progress,
  signal?: AbortSignal
): Promise<SessionCompressionScan> {
  const rows: Entry[] = []
  const ranges = histories.get(file) ?? new WeakMap<Entry, Range>()
  histories.set(file, ranges)
  const reader = auditEngine()
  reader.audit({ records: { begin: defaults.threshold } })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  type Projection = Omit<Entry, 'ref' | 'line' | 'end'> & { pair?: [number, number, number] }
  let pending: Projection | undefined
  const { diagnosticCount, sourceFingerprint } = await visitJsonlFile(
    file,
    ({ history, sourceRef: ref, lineEnd, sequence, parseError }) => {
      const data =
        pending ?? reader.record<Projection>('scan', new Uint8Array(), sequence, ref.byteEnd - ref.byteStart)
      pending = undefined
      const { pair, ...value } = data
      const row: Entry = {
        id: value.id,
        sequence,
        ref,
        end: lineEnd ?? ref.byteEnd,
        line: ref.line,
        turn: value.turn,
        kind: value.kind,
        mediaBytes: value.mediaBytes,
        media: value.media,
        label: value.label,
        detail: parseError ?? value.detail,
        timestamp: value.timestamp ?? undefined,
        byteSize: value.byteSize,
        recordType: value.recordType ?? undefined,
        payloadType: value.payloadType ?? undefined,
        actions: value.actions
      }
      if (value.longest !== undefined) row.longest = value.longest
      if (value.callId !== undefined) {
        row.callId = value.callId
        row.toolName = value.toolName
      }
      if (value.fields) row.fields = value.fields
      if (history && row.actions.includes('compaction-history') && history[1] - history[0] >= 65536)
        ranges.set(row, { start: ref.byteStart, end: ref.byteEnd, interior: history })
      rows.push(row)
      if (pair) {
        const [event, message, bytes] = pair
        rows[event - 1].mirrorOf = message
        if (bytes) rows[event - 1].actions.push('event-messages')
      }
    },
    progress,
    signal,
    undefined,
    ({ sequence, type, payloadType: sub, mediaRanges, role }, bytes) => {
      const candidate =
        type === 'compacted' ||
        (type === 'response_item' &&
          ((sub === 'message' && role !== 'developer') || sub?.endsWith('_output')))
      const projected =
        candidate && mediaRanges && bytes.length >= 65536
          ? projectImages(bytes, decoder, mediaRanges)
          : undefined
      if (projected) reader.audit({ records: { options: { images: imageMetadata(projected.images) } } })
      pending = reader.record<Projection>('scan', projected?.small ?? bytes, sequence, bytes.length)
    }
  )
  const { stats, turnCount, names } = reader.audit<{
    stats: RuleStats
    turnCount: number
    names: [number, string, string][]
  }>({ records: 'finish' })
  for (const [seq, name, label] of names) {
    rows[seq - 1].toolName = name
    rows[seq - 1].label = label
  }
  return {
    sourceFingerprint: sourceFingerprint!,
    rows,
    turnCount,
    invalidRecords: diagnosticCount,
    rules: (Object.keys(rules) as Rule[]).map((id) => ({
      id,
      affectedRecords: 0,
      occurrences: 0,
      candidateBytes: 0,
      ...stats[id]
    }))
  }
}
