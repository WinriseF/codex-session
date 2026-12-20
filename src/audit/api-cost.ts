import type { ApiRates as Rates, ApiCostEstimate, ApiCostStep } from '../contracts.js'
export type { ApiCostEstimate, ApiCostStep }
// Adapted from the MIT reference. See vendor/README.md.

import { auditTask } from './core.js'
import type { SessionTokenUsage, TokenUsageNumbers } from './types.js'

type ApiRates = Rates<number>
type ModelPrice = {
  aliases?: string[]
  rates: ApiRates
  longContext?: { minInputTokens: number; rates: ApiRates }
}
export type PriceCatalog = { unitTokens: number; models: Record<string, ModelPrice> }

export function estimateApiCost(
  usage: Pick<SessionTokenUsage, 'status' | 'scope' | 'complete' | 'total' | 'pricingConflict'> & {
    samples: readonly (TokenUsageNumbers & { model?: string | null; responseOnly?: boolean })[]
  },
  priceCatalog: PriceCatalog,
  fallbackModel?: string
): ApiCostEstimate | undefined {
  const run = auditTask()
  const { status, scope, complete, pricingConflict, total, samples } = usage
  if (
    !run({
      pricing: { status, scope, complete, pricingConflict, total, catalog: priceCatalog, fallbackModel }
    })
  )
    return
  for (let i = 0; i < samples.length; i += 1024) {
    if (!run({ costPage: samples.slice(i, i + 1024) })) return
  }
  return run<ApiCostEstimate | null>('finishCost') ?? undefined
}
