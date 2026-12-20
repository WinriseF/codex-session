// Exercise both public pricing paths with deterministic integer weights.
// These units are for local verification only and never represent a bill.
import { estimateApiCost, usageBuckets } from '../dist/audit/index.js'
import { priceCoverage, sessionCard } from '../dist/audit/analytics.js'

export function measurePricing({ entry, report }, detail) {
  const names = new Set(entry.samples.map((s) => s.model).filter(Boolean))
  const model = {
    rates: { input: 2, cachedInput: 1, cacheWriteInput: 3, output: 4 },
    longContext: {
      minInputTokens: 1024,
      rates: { input: 4, cachedInput: 2, cacheWriteInput: 6, output: 8 }
    }
  }
  const catalog = { unitTokens: 1, models: Object.fromEntries([...names].map((name) => [name, model])) }
  const card = sessionCard(
    { key: entry.id, file: { name: '', size: entry.size, lastModified: 0 } },
    entry,
    report
  )
  const groups = usageBuckets(entry, card, catalog)
  const estimate = estimateApiCost(detail.result.tokenUsage, catalog)
  return {
    recorded: card.recordedTokens,
    tokens: card.tokens,
    steps: groups.reduce((sum, group) => sum + group.steps, 0),
    stepTokens: groups.reduce((sum, group) => sum + group.tokens, 0),
    coverage: priceCoverage(groups),
    total: estimate?.total,
    priced: estimate?.steps.length
  }
}
