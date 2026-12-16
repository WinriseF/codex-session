import type { TimelineAnalysis, Counts } from '../index.js'
import { asNumber, asObject, type RecordEnvelope } from './record-utils.js'
import type { SessionMetadata, SessionTokenUsage, SessionPerformance, ParseDiagnostic } from './types.js'

const iso = (n: number | null) => (n === null ? undefined : new Date(n).toISOString())
const counters = ({ visibleOutput: _, ...counts }: Counts) => counts

// Convert already reconciled Rust steps and turn measurements. Never pair or
// subtract cumulative samples a second time on the detail path.
export function adapt({ summary, turns }: TimelineAnalysis, records: RecordEnvelope[]) {
  const { meta: m, tokenUsage: u } = summary
  const models = m.turnModelIndices?.map((i) => m.models[i]) ?? m.models
  const meta: SessionMetadata = {
    id: m.id ?? undefined,
    cwd: m.cwd ?? undefined,
    startedAt: m.startedAt ?? undefined,
    endedAt: m.endedAt ?? undefined,
    model: models.at(-1),
    models,
    cliVersion: m.cliVersion ?? undefined,
    gitBranch: m.gitBranch ?? undefined,
    forkedFromId: m.forkedFromId ?? undefined,
    isSubagent: m.isSubagent
  }
  const tokenUsage: SessionTokenUsage = {
    status: u.status,
    scope: u.scope,
    complete: u.complete,
    contextWindow: u.contextWindow ?? undefined,
    total: u.total ? counters(u.total) : undefined,
    totalSource: u.totalSource ?? undefined,
    samples: u.steps.map((s) => {
      const { sequence } = s.sourceRef
      const e = records[sequence - 1]
      const info = asObject(asObject(e.record?.payload)?.info)
      return {
        ...counters(s.usage),
        sequence,
        id: 'token-' + sequence,
        sourceRef: e.sourceRef,
        model: s.model ?? undefined,
        cwd: s.cwd ?? undefined,
        turnId: s.turnId ?? undefined,
        timestamp: s.timestamp ?? undefined,
        ...(s.responseRef?.sequence === sequence
          ? { responseOnly: true as const }
          : { contextWindow: asNumber(info?.model_context_window) })
      }
    })
  }
  const performance: SessionPerformance = {
    turns: turns.map((t) => ({
      id: t.id,
      startedAt: iso(t.start),
      firstResponseAt: iso(t.first),
      endedAt: iso(t.end),
      firstResponseLatencyMs: t.firstResponseLatencyMs ?? undefined,
      firstResponseSource: t.firstResponseSource ?? undefined,
      durationMs: t.durationMs ?? undefined,
      durationSource: t.durationSource ?? undefined,
      model: t.model ?? undefined,
      cwd: t.cwd ?? undefined,
      outputTokens: t.outputTokens,
      requestCount: t.requestCount
    }))
  }
  const warnings: ParseDiagnostic[] = summary.diagnostics.samples
    .filter((d) => d.code.startsWith('TOKEN_'))
    .map((d) => ({
      code: d.code,
      id: d.code + '-' + d.sourceRef.sequence,
      message: d.code,
      sourceRef: records[d.sourceRef.sequence - 1].sourceRef,
      severity: d.severity ?? 'warning'
    }))
  return { meta, tokenUsage, performance, warnings }
}
