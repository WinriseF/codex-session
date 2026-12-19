import { estimateApiCost, type PriceCatalog } from './api-cost.js'
import type { TimelineFile } from '../index.js'
import type { SessionSummary, Bucket } from './collection.js'
import { localDateKey, normalizeProjectKey } from './grouping.js'
import { sumCounts } from './metrics.js'
import { empty } from './collection.js'
// Persist neither the detail nor a second copy of the steps. Price groups
// independently so one unknown model never gets the final model's rate.
export function usageBuckets(
  entry: TimelineFile,
  card: Pick<SessionSummary, 'complete' | 'scope' | 'recordedTokens' | 'tokens'>,
  catalog?: PriceCatalog
) {
  const groups = new Map<string, Bucket>()
  const byModel = new Map<string, { samples: TimelineFile['samples'][number][]; buckets: Bucket[] }>()
  let previous: Bucket | undefined
  let cwd = entry.cwd
  let project = normalizeProjectKey(cwd)
  const priceable = card.complete && card.scope === 'session' && card.recordedTokens === card.tokens
  for (const s of entry.samples) {
    const day = localDateKey(s.timestamp ?? undefined)
    const current = s.cwd ?? entry.cwd
    if (current !== cwd) {
      cwd = current
      project = normalizeProjectKey(cwd)
    }
    const model = s.model ?? ''
    // Most requests stay in the same project, model and local day.
    if (!previous || previous.day !== day || previous.project !== project || previous.model !== model) {
      const key = JSON.stringify([day, project, model])
      previous = groups.get(key)
      if (!previous) {
        previous = { ...empty(), day, project, model }
        groups.set(key, previous)
      }
    }
    const b = previous
    b.steps++
    b.tokens += s.total
    b.input += s.input
    b.output += s.output
    b.cached += s.cachedInput
    if (card.scope === 'possibly-inherited') b.inherited += s.total
    if (!catalog || !model || !priceable) continue
    let group = byModel.get(model)
    if (!group) {
      group = { samples: [], buckets: [] }
      byModel.set(model, group)
    }
    group.samples.push(s)
    group.buckets.push(b)
  }
  if (!catalog) return [...groups.values()]
  for (const { samples, buckets } of byModel.values()) {
    const total = sumCounts(samples)
    // Pricing consumes only model and counts. Timeline samples omit audit source references.
    const cost = estimateApiCost({ status: 'available', scope: 'session', total, samples }, catalog)
    cost?.steps.forEach((step, i) => {
      buckets[i].cost += step.cost
      buckets[i].priced++
    })
  }
  return [...groups.values()]
}
