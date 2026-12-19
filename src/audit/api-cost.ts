// Adapted from the MIT reference. See vendor/README.md.

import { auditTask } from './core.js'
import type { SessionTokenUsage, TokenUsageNumbers } from './types.js'

type ApiRates = { input: number; cachedInput: number; cacheWriteInput: number; output: number }
type ModelPrice = {
  aliases?: string[]
  rates: ApiRates
  longContext?: { minInputTokens: number; rates: ApiRates }
}
type CostParts = ApiRates

export type ApiCostStep = { step: number; model: string; cost: number; cumulative: number }
export type ApiCostEstimate = { total: number; parts: CostParts; steps: ApiCostStep[] }

export type PriceCatalog = { unitTokens: number; models: Record<string, ModelPrice> }

function numbers(v: TokenUsageNumbers) {
  return [v.input, v.cachedInput, v.cacheWriteInput, v.output, v.total]
}

export function estimateApiCost(
  usage: Pick<SessionTokenUsage, 'status' | 'scope' | 'complete' | 'total'> & {
    samples: readonly (TokenUsageNumbers & { model?: string | null; responseOnly?: boolean })[]
  },
  priceCatalog: PriceCatalog,
  fallbackModel?: string
): ApiCostEstimate | undefined {
  if (!Number.isFinite(priceCatalog.unitTokens) || priceCatalog.unitTokens <= 0) return
  const total = usage.total
  if (
    usage.status !== 'available' ||
    usage.scope !== 'session' ||
    usage.complete === false ||
    !total ||
    !usage.samples.length
  )
    return
  const valid = (v: number) => Number.isSafeInteger(v) && v >= 0
  if (!numbers(total).every(valid)) return
  const samples = []
  for (const s of usage.samples) {
    const counts = numbers(s)
    if (!counts.every(valid)) return
    samples.push([s.model ?? (s.responseOnly ? undefined : fallbackModel), counts])
  }
  if (Object.values(priceCatalog.models).some((m) => m.longContext && !valid(m.longContext.minInputTokens)))
    return
  const pricing = {
    unit: priceCatalog.unitTokens,
    models: Object.entries(priceCatalog.models),
    total: numbers(total),
    samples
  }
  return auditTask()<ApiCostEstimate | null>({ pricing }) ?? undefined
}
