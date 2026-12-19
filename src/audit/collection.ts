import type {
  TimelineFileReport,
  TimelineFile,
  TimelineFilter,
  createTimeline,
  SessionOrder
} from '../index.js'
import type { UsageTotals as Totals, UsageBucket } from '../contracts.js'
import type { SessionSource, SessionTokenUsage } from './types.js'
import { tokenEvidence } from './metrics.js'
import {
  normalizeProjectKey,
  UNKNOWN_PROJECT,
  collectionBackend,
  type CollectionBackend
} from './grouping.js'
const MiB = 1024 ** 2
export type ParseCoverage = Pick<
  TimelineFileReport,
  'opaqueExecs' | 'partialExecs' | 'unlinkedContinuations' | 'unlinkedResults' | 'truncatedFields'
>
export type SessionSummary = {
  key: string
  source: SessionSource
  primary: string
  projectKeys: string[]
  meta: { startedAt?: string; endedAt?: string; model?: string; models: string[] }
  activity: { reasoningShareOfOutput?: number; toolRequestRate?: number }
  tokens?: number
  recordedTokens?: number
  decodedBytes: number
  complete: boolean
  estimate?: { cost: number; priced: number }
  sessionId?: string
  parentId?: string
  scope: SessionTokenUsage['scope']
  requestCount: number
  warningCount: number
  coverage: ParseCoverage
}
export type SessionCollectionFilters = {
  fileSize?: number | 'underMiB'
  order?: SessionOrder
  dateFrom?: string
  dateTo?: string
  projectKey?: string
  model?: string
}
type Timeline = Awaited<ReturnType<typeof createTimeline>>
export const emptyCoverage: ParseCoverage = {
  opaqueExecs: 0,
  partialExecs: 0,
  unlinkedContinuations: 0,
  unlinkedResults: 0,
  truncatedFields: 0
}
export const coverageKeys = Object.keys(emptyCoverage) as (keyof ParseCoverage)[]

// Keep steps and turns in the Worker. Only this card is needed for the virtual list.
export function sessionCard(
  source: { key: string; file: Pick<File, 'name' | 'size' | 'lastModified'> },
  entry: TimelineFile,
  report: TimelineFileReport
): SessionSummary {
  const { lineCount, recordCount, scope, stepCount, warningCount, reasoningShareOfOutput, toolRequestRate } =
    report
  const coverage = { ...emptyCoverage }
  for (const key of coverageKeys) coverage[key] = report[key]
  const { file, key } = source
  const root = normalizeProjectKey(entry.cwd)
  let primary = root
  const projects = new Map([[primary, 0]])
  const models = new Set(entry.models)
  for (const step of entry.samples) {
    if (step.model) models.add(step.model)
    if (!step.cwd || step.cwd === entry.cwd) continue
    const project = normalizeProjectKey(step.cwd)
    if (project === UNKNOWN_PROJECT) continue
    const count = (projects.get(project) ?? 0) + 1
    projects.set(project, count)
    if (root === UNKNOWN_PROJECT && count > (projects.get(primary) ?? 0)) primary = project
  }
  if (projects.size > 1) projects.delete(UNKNOWN_PROJECT)
  return {
    key,
    sessionId: report.sessionId,
    parentId: report.parentId,
    primary,
    projectKeys: [...projects.keys()],
    source: { name: file.name, lastModified: file.lastModified, size: file.size, lineCount, recordCount },
    meta: {
      startedAt: entry.startedAt ?? undefined,
      endedAt: entry.endedAt ?? undefined,
      model: entry.model ?? undefined,
      models: [...models]
    },
    tokens: tokenEvidence(entry.samples, entry.total ?? undefined).total,
    recordedTokens: entry.total ?? undefined,
    decodedBytes: report.bytesRead,
    complete: report.complete,
    scope,
    requestCount: stepCount,
    warningCount,
    coverage,
    activity: {
      reasoningShareOfOutput: reasoningShareOfOutput ?? undefined,
      toolRequestRate: toolRequestRate ?? undefined
    }
  }
}

export function queryCollection(
  db: Timeline,
  { projectKey, model, fileSize, dateFrom, dateTo, order = 'newest' }: SessionCollectionFilters,
  index?: UsageIndex,
  previous?: CollectionView
) {
  const base: TimelineFilter = {
    project: projectKey,
    model,
    ...(fileSize === 'underMiB' ? { maxBytes: MiB } : { minBytes: fileSize })
  }
  const filter = { ...base, dateFrom, dateTo }
  const sameBase =
    previous &&
    previous.projectKey === projectKey &&
    previous.model === model &&
    previous.fileSize === fileSize
  const sameRange = sameBase && previous.dateFrom === dateFrom && previous.dateTo === dateTo
  if (sameRange && previous.order === order) return previous
  const metrics = sameRange ? previous.metrics : db.query(filter)
  const chart = sameBase ? previous.chart : dateFrom || dateTo ? db.query(base).daily : metrics.daily
  const backend = (db as Timeline & { [collectionBackend]?: CollectionBackend })[collectionBackend]
  const rank = (by: typeof order) => {
    if (backend && metrics.sourceIds.length) return backend(filter, by)
    const ids: string[] = []
    for (let offset = 0; offset < metrics.sourceIds.length; offset += 1000)
      for (const item of db.storageRanking({ ...filter, order: by, offset, limit: 1000 }))
        ids.push(item.sourceId)
    return ids
  }
  const largest = sameRange ? previous.largest : rank('largest')
  const usage = sameRange
    ? previous.usage
    : index && usageBreakdown(index, metrics.sourceIds, { projectKey, model, dateFrom, dateTo })
  return {
    usage,
    metrics,
    chart,
    dateFrom,
    dateTo,
    projectKey,
    model,
    fileSize,
    order,
    largest,
    ordered: order === 'largest' ? largest : rank(order)
  }
}

export type CollectionView = {
  usage: ReturnType<typeof usageBreakdown> | undefined
  metrics: ReturnType<Timeline['query']>
  chart: ReturnType<Timeline['query']>['daily']
  largest: string[]
  ordered: string[]
  order: NonNullable<SessionCollectionFilters['order']>
} & Omit<SessionCollectionFilters, 'order'>

// Use for one committed index revision only. A sort change only needs one
// ranking, and moving the date brush preserves the unfiltered chart.
export function collectionQuery(db: Timeline, index: UsageIndex) {
  let previous: CollectionView | undefined
  return (filters: SessionCollectionFilters) => {
    previous = queryCollection(db, filters, index, previous)
    return previous
  }
}
export type Bucket = UsageBucket
const empty = (): Totals => ({
  steps: 0,
  tokens: 0,
  input: 0,
  cached: 0,
  output: 0,
  cost: 0,
  priced: 0,
  inherited: 0
})

export type UsageIndex = Map<string, Bucket[]>
// Precomputed public arrays can be queried without a timeline or WASM.
export function usageBreakdown(index: UsageIndex, ids: string[], filters: SessionCollectionFilters) {
  const models = new Map<string, Totals>(),
    days = new Map<string, Totals>()
  const total = empty()
  const fields = Object.keys(total) as (keyof Totals)[]
  function row(map: Map<string, Totals>, k: string) {
    if (!map.has(k)) map.set(k, empty())
    return map.get(k)!
  }
  for (const id of ids)
    for (const b of index.get(id) ?? []) {
      if (
        (filters.model && b.model !== filters.model) ||
        (filters.projectKey && b.project !== filters.projectKey)
      )
        continue
      if (
        (filters.dateFrom && (!b.day || b.day < filters.dateFrom)) ||
        (filters.dateTo && (!b.day || b.day > filters.dateTo))
      )
        continue
      const model = row(models, b.model),
        day = row(days, b.day ?? '')
      for (const k of fields) {
        total[k] += b[k]
        model[k] += b[k]
        day[k] += b[k]
      }
    }
  return {
    total,
    models: [...models].sort((a, b) => b[1].tokens - a[1].tokens),
    days: [...days].sort((a, b) => b[0].localeCompare(a[0]))
  }
}

export function priceCoverage(rows: Bucket[]) {
  return rows.reduce((sum, b) => ({ cost: sum.cost + b.cost, priced: sum.priced + b.priced }), {
    cost: 0,
    priced: 0
  })
}
export function matchesIdentity(s: SessionSummary, query: string) {
  const term = query.trim().toLowerCase()
  return (
    !!term && [s.key, s.sessionId, s.parentId, ...s.projectKeys].some((v) => v?.toLowerCase().includes(term))
  )
}
export const versionOf = (key: string, file: { size: number; lastModified: number }) =>
  JSON.stringify([key, file.size, file.lastModified])

export function collectionInfo(sessions: SessionSummary[]) {
  const parents = new Map<string, SessionSummary | null>()
  let missing = 0,
    decoded = 0
  for (const s of sessions) {
    if (s.tokens === undefined) missing++
    decoded += s.decodedBytes
    if (s.sessionId) parents.set(s.sessionId, parents.has(s.sessionId) ? null : s)
  }
  return {
    missing,
    decoded,
    parents,
    related: sessions.filter((s) => s.parentId || s.scope === 'possibly-inherited')
  }
}
export function hasCoverageGaps(coverage: ParseCoverage) {
  return coverageKeys.some((key) => coverage[key] > 0)
}
export function collectionCoverage(sessions: SessionSummary[]) {
  const counts = { ...emptyCoverage }
  let affected = 0
  for (const { coverage } of sessions) {
    if (hasCoverageGaps(coverage)) affected++
    for (const key of coverageKeys) counts[key] += coverage[key]
  }
  return { counts, affected }
}
