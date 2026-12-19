import { auditTask } from '../core.js'
import type { SessionCompressionRecord as Entry } from '../types.js'
import { category } from './events.js'
export * from './events.js'
export function breakdown(rows: Entry[], size: number) {
  const summary = auditTask()<{ bytes: Record<string, number>; count: number; largest: number[] }>({
    breakdown: [
      size,
      rows.map((row) => [
        category(row),
        row.byteSize,
        row.mediaBytes,
        row.media.map((item) => [item.type.startsWith('image/'), item.bytes])
      ])
    ]
  })
  return { ...summary, largest: summary.largest.map((i) => rows[i]) }
}
