import type { PriceCatalog } from './api-cost.js'
import { auditTask } from './core.js'
import type { TimelineFile } from '../index.js'
import type { SessionSummary, Bucket } from './collection.js'
import { localDateKey } from './grouping.js'

export function usageBuckets(
  entry: TimelineFile,
  card: Pick<SessionSummary, 'complete' | 'scope' | 'recordedTokens' | 'tokens'>,
  catalog?: PriceCatalog
) {
  const run = auditTask()
  const { complete, scope, tokens, recordedTokens } = card
  run({
    grouping: {
      cwd: entry.cwd,
      pricingConflict: entry.pricingConflict,
      complete,
      scope,
      tokens,
      recordedTokens,
      catalog
    }
  })
  for (let i = 0; i < entry.samples.length; i += 1024) {
    const page = entry.samples.slice(i, i + 1024)
    run({ usagePage: [page, page.map((s) => localDateKey(s.timestamp ?? undefined))] })
  }
  const rows = run<Bucket[]>('finishUsage')
  for (const row of rows) row.day ??= undefined
  return rows
}
