import type {
  TokenUsageSample,
  TokenUsageNumbers,
  PerformanceMetrics,
  TurnPerformance,
  SessionParseResult
} from './types.js'
import type { RecordEnvelope } from './record-utils.js'
import { asObject, asString } from './record-utils.js'

/** @internal Use structured source fields, never UI previews or the last session model. */
export function compactionModels(result: SessionParseResult, records: RecordEnvelope[]) {
  const hints = new Map<number, string>()
  const { samples } = result.tokenUsage
  if (!samples.some((s) => s.responseOnly && !s.model && s.turnId)) return hints
  const models = new Map<string, string>()
  const ambiguous = new Set<string>()
  const compactions = new Map<number, string>()
  for (const event of result.trajectory)
    if (event.kind === 'compact' && event.turnId) compactions.set(event.refs[0].line, event.turnId)
  for (const { record } of records) {
    if (record?.type !== 'turn_context') continue
    const p = asObject(record.payload),
      id = asString(p?.turn_id),
      model = asString(p?.model)
    if (!id || !model) continue
    if (models.has(id) && models.get(id) !== model) ambiguous.add(id)
    models.set(id, model)
  }
  for (const { model, turnId } of samples) {
    if (model && turnId && models.get(turnId) !== model) ambiguous.add(turnId)
  }
  for (const s of samples) {
    if (!s.responseOnly || s.model || !s.turnId || ambiguous.has(s.turnId)) continue
    const model = models.get(s.turnId)
    const response = records[s.sequence - 1]?.record,
      next = records[s.sequence]
    if (!model || response?.type !== 'token_usage_record' || asObject(response.payload)?.turn_id !== s.turnId)
      continue
    if (
      next?.record?.type === 'compacted' &&
      next.sourceRef.line === s.sourceRef.line + 1 &&
      compactions.get(next.sourceRef.line) === s.turnId
    )
      hints.set(s.sequence, model)
  }
  return hints
}
export function commandStats(processes: SessionParseResult['processes']) {
  const stats = { count: 0, successful: 0, failed: 0 }
  for (const p of processes) {
    stats.count += p.analysis?.commands.length ?? 0
    if (p.status === 'completed') stats.successful++
    if (p.status === 'failed' || p.status === 'interrupted') stats.failed++
  }
  return stats
}

export function sumCounts(samples: readonly TokenUsageNumbers[]) {
  const total: TokenUsageNumbers = {
    input: 0,
    freshInput: 0,
    cachedInput: 0,
    cacheWriteInput: 0,
    output: 0,
    reasoningOutput: 0,
    total: 0
  }
  const keys = Object.keys(total) as (keyof TokenUsageNumbers)[]
  for (const sample of samples) for (const key of keys) total[key] += sample[key]
  return total
}

// Preserve both pieces of evidence when a cumulative counter trails known steps.
// The SDK timeline includes every observed step, plus any positive remainder.
export function tokenEvidence(samples: readonly { total: number }[], recorded?: number) {
  const steps = samples.reduce((sum, sample) => sum + sample.total, 0)
  const conflict = recorded !== undefined && recorded < steps
  return { steps, conflict, total: conflict ? steps : recorded }
}

export function peakUsage(samples: TokenUsageSample[], fallback?: number) {
  const peak = samples.reduce<TokenUsageSample | undefined>(
    (best, sample) => (!best || sample.total > best.total ? sample : best),
    undefined
  )
  const window = peak?.contextWindow ?? (samples.length === 1 ? fallback : undefined)
  return { peak: peak?.total, window }
}

// Use the original sequence numbers and keep both extrema of each bucket.
export function chartSamples(samples: TokenUsageSample[]) {
  const points: number[] = []
  const stride = samples.length <= 1000 ? 1 : Math.ceil((samples.length - 2) / 499)
  for (let start = 1; start < samples.length - 1; start += stride) {
    let min = start,
      max = start
    for (let i = start + 1; i < Math.min(samples.length - 1, start + stride); i++) {
      if (samples[i].total < samples[min].total) min = i
      if (samples[i].total >= samples[max].total) max = i
    }
    points.push(Math.min(min, max))
    if (min !== max) points.push(Math.max(min, max))
  }
  if (samples.length) points.unshift(0)
  if (samples.length > 1) points.push(samples.length - 1)
  return points.map((i) => {
    const { freshInput, cachedInput, output, reasoningOutput } = samples[i]
    return { request: i + 1, freshInput, cachedInput, output, reasoningOutput }
  })
}

function elapsed(start?: string, end?: string) {
  return start && end ? Date.parse(end) - Date.parse(start) : NaN
}

export function summarizePerformance(turns: TurnPerformance[]): PerformanceMetrics {
  const latencies: number[] = []
  let totalLatency = 0
  let completedTurnCount = 0
  let totalDuration = 0
  let completedOutput = 0
  let requestCount = 0
  let outputTokens = 0
  for (const turn of turns) {
    requestCount += turn.requestCount
    outputTokens += turn.outputTokens
    const latency = turn.firstResponseLatencyMs ?? elapsed(turn.startedAt, turn.firstResponseAt)
    if (latency >= 0) {
      latencies.push(latency)
      totalLatency += latency
    }
    const duration =
      turn.durationMs && turn.durationMs > 0 ? turn.durationMs : elapsed(turn.startedAt, turn.endedAt)
    if (duration > 0) {
      completedTurnCount++
      totalDuration += duration
      completedOutput += turn.outputTokens
    }
  }
  latencies.sort((a, b) => a - b)
  const percentile = (p: number) => latencies[Math.ceil(latencies.length * p) - 1]
  return {
    turnCount: turns.length,
    firstResponseCount: latencies.length,
    completedTurnCount,
    requestCount,
    outputTokens,
    firstResponseAverageMs: latencies.length ? totalLatency / latencies.length : undefined,
    firstResponseP50Ms: percentile(0.5),
    firstResponseP95Ms: percentile(0.95),
    averageTurnDurationMs: completedTurnCount ? totalDuration / completedTurnCount : undefined,
    outputTokensPerSecond:
      totalDuration && completedOutput ? completedOutput / (totalDuration / 1000) : undefined
  }
}

export function tokenMetrics(
  usage: SessionParseResult['tokenUsage'],
  inferredModels: ReadonlyMap<number, string> = new Map()
) {
  const { conflict, steps } = tokenEvidence(usage.samples, usage.total?.total)
  const total = conflict ? sumCounts(usage.samples) : usage.total
  const requests = usage.samples.length
  const average = requests ? Math.round(steps / requests) : undefined
  const { peak, window: contextWindow } = peakUsage(usage.samples, usage.contextWindow)
  const cacheRate = total?.input ? (total.cachedInput / total.input) * 100 : 0
  const contextRate =
    contextWindow && peak !== undefined ? Math.min((peak / contextWindow) * 100, 100) : undefined
  const reasoningRate = total?.output ? total.reasoningOutput / total.output : undefined
  const inferred = inferredModels.size ? usage.samples.filter((s) => inferredModels.has(s.sequence)) : []

  const inferredTokens = inferred.reduce((n, s) => n + s.total, 0)
  return {
    conflict,
    steps,
    total,
    requests,
    average,
    peak,
    contextWindow,
    cacheRate,
    contextRate,
    reasoningRate,
    inferred,
    inferredTokens
  }
}
