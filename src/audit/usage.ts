import type { PriceCatalog } from './api-cost.js'
import { auditTask } from './core.js'
import type { TimelineFile } from '../index.js'
import type { SessionSummary, Bucket } from './collection.js'
import { localDateKey, normalizeProjectKey } from './grouping.js'

export function usageBuckets(
  entry: TimelineFile,
  card: Pick<SessionSummary, 'complete' | 'scope' | 'recordedTokens' | 'tokens'>,
  catalog?: PriceCatalog
) {
  const ids = new Map<string, number>(),
    names: string[] = []
  function intern(value: string) {
    const id = ids.get(value)
    if (id !== undefined) return id
    ids.set(value, names.length)
    return names.push(value) - 1
  }
  let cwd = entry.cwd,
    project = intern(normalizeProjectKey(cwd))
  const priceable =
    card.complete &&
    card.scope === 'session' &&
    card.recordedTokens === card.tokens &&
    catalog &&
    Number.isFinite(catalog.unitTokens) &&
    catalog.unitTokens > 0 &&
    Object.values(catalog.models).every(
      (m) =>
        !m.longContext ||
        (Number.isSafeInteger(m.longContext.minInputTokens) && m.longContext.minInputTokens >= 0)
    )
  const samples = entry.samples.map((s) => {
    const current = s.cwd ?? entry.cwd
    if (current !== cwd) {
      cwd = current
      project = intern(normalizeProjectKey(cwd))
    }
    return [
      [intern(localDateKey(s.timestamp ?? undefined) ?? ''), project, intern(s.model ?? '')],
      [s.input, s.cachedInput, s.cacheWriteInput, s.output, s.total]
    ]
  })
  const grouping = {
    names,
    samples,
    inherited: card.scope === 'possibly-inherited',
    unit: priceable ? catalog.unitTokens : undefined,
    models: priceable ? Object.entries(catalog.models) : []
  }
  const rows = auditTask()<[[number, number, number], Omit<Bucket, 'model' | 'project' | 'day'>][]>({
    grouping
  })
  return rows.map(([[day, project, model], totals]): Bucket => ({
    ...totals,
    day: names[day] || undefined,
    project: names[project],
    model: names[model]
  }))
}
