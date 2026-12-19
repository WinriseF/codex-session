// Adapted from the MIT reference. See vendor/README.md.
import { optional } from '../parser.js'
import { auditEngine } from '../core.js'
import { visitJsonlFile } from '../jsonl-reader.js'
import type { SessionCompressionRecord as Entry, SessionCompressionScan } from '../types.js'
import { defaults } from './rules.js'

export type Progress = import('../jsonl-reader.js').Progress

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
  const { diagnosticCount, sourceFingerprint } = await visitJsonlFile(
    file,
    reader,
    signal,
    ({ history, row: data, pair }) => {
      const row: Entry = optional(data)
      if (row.callId !== undefined) row.toolName ??= undefined
      if (history) ranges.set(row, { start: row.ref.byteStart, end: row.ref.byteEnd, interior: history })
      rows.push(row)
      if (pair) {
        const [event, message, rule] = pair
        const mirror = rows[event - 1]
        mirror.mirrorOf = message
        if (rule) mirror.actions.push(rule)
      }
    },
    progress
  )
  const { rules, turnCount, names } = reader.audit<import('../../contracts.js').ArchiveTotals>({
    records: 'finish'
  })
  for (const [seq, name, label] of names) {
    rows[seq - 1].toolName = name
    rows[seq - 1].label = label
  }
  return {
    sourceFingerprint: sourceFingerprint!,
    rows,
    turnCount,
    invalidRecords: diagnosticCount,
    rules
  }
}
