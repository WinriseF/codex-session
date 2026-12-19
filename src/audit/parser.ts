// Rust resolves graph links and trace order. Materialize each SDK object
// once; messages, tools and steps share the same source reference objects.
import type { TimelineAnalysis } from '../timeline.js'
import type { bind } from '../wasm.js'
import type {
  FileAudit,
  ParseDiagnostic,
  ProcessRun,
  RequestActivity,
  SourceRef,
  ToolActivity,
  ToolCategoryMetrics,
  TraceEvent,
  SessionMetadata,
  SessionPerformance,
  SessionTokenUsage,
  TokenUsageSample
} from './types.js'

type Engine = ReturnType<typeof bind>
type Links<T> = Omit<T, 'sourceRefs'> & { sourceRefs: number[] }
type Request = Omit<RequestActivity, 'toolCallIds' | 'sourceRef'> & {
  toolCallIds: number[]
  sourceRef: number
}
type Event = Omit<TraceEvent, 'tool' | 'step' | 'refs'> & {
  tool?: number
  step?: number
  refs: number[]
  stored?: boolean
}
type Summary = {
  meta: SessionMetadata
  tokenUsage: Omit<SessionTokenUsage, 'samples'>
  turns: SessionPerformance['turns']
  warnings: ParseDiagnostic[]
  categories: ToolCategoryMetrics[]
  inferred: [number, string][]
  diagnostics: ParseDiagnostic[]
}
type Page =
  | { tools: Links<ToolActivity>[] }
  | { processes: Links<ProcessRun>[] }
  | { trace: Event[] }
  | { requests: [TokenUsageSample, Request][] }

// Null encodes an absent SDK property in the private typed projections.
// Never apply this conversion recursively to user tool arguments.
type WithoutNull<T> = { [K in keyof T]: Exclude<T[K], null> | (null extends T[K] ? undefined : never) }
export function optional<T extends object>(value: T) {
  const row = value as Record<string, unknown>
  for (const key in row) if (row[key] === null) row[key] = undefined
  return value as WithoutNull<T>
}

export function parseCodexSession(
  refs: SourceRef[],
  analysis: TimelineAnalysis,
  restored: Map<string, unknown>,
  engine: Engine
) {
  const run = engine.audit
  const { categories, diagnostics, inferred, meta, tokenUsage, turns, warnings } = run<Summary>({
    detail: { finish: analysis.partialExecs }
  })
  const samples: TokenUsageSample[] = []
  const tools: ToolActivity[] = [],
    requests: RequestActivity[] = [],
    processes: ProcessRun[] = [],
    trajectory: TraceEvent[] = []
  const ref = (n: number) => refs[n - 1]
  for (let page = run<Page>({ detail: 'page' }); page; page = run<Page>({ detail: 'page' })) {
    if ('tools' in page) {
      for (const t of page.tools) {
        tools.push(Object.assign(optional(t), { sourceRefs: t.sourceRefs.map(ref) }) as ToolActivity)
      }
    } else if ('processes' in page) {
      for (const p of page.processes)
        processes.push(Object.assign(optional(p), { sourceRefs: p.sourceRefs.map(ref) }))
    } else if ('requests' in page) {
      for (const [sample, request] of page.requests) {
        resolveSource(sample, refs)
        samples.push(sample)
        requests.push(
          Object.assign(optional(request), {
            toolCallIds: request.toolCallIds.map((n) => tools[n].id),
            sourceRef: sample.sourceRef
          })
        )
      }
    } else
      for (const e of page.trace) {
        const tool = e.tool === undefined ? undefined : tools[e.tool]
        const event: TraceEvent = {
          id: e.id,
          kind: e.kind,
          turn: e.turn,
          turnId: e.turnId ?? undefined,
          timestamp: e.timestamp ?? undefined,
          preview: e.preview,
          refs: tool?.sourceRefs ?? e.refs.map(ref)
        }
        if (tool) {
          if (e.stored) event.resolvedInput = restored.get(tool.callId!)
          event.tool = tool
          event.parentId = e.parentId
        } else if (e.step !== undefined) event.step = requests[e.step]
        trajectory.push(event)
      }
  }
  for (const d of diagnostics) resolveSource(d, refs)
  restored.clear()
  for (const d of warnings) resolveSource(d, refs)
  for (const t of turns) optional(t)
  return {
    data: {
      meta: optional(meta),
      tokenUsage: Object.assign(optional(tokenUsage), { samples }),
      performance: { turns },
      activity: { requests, tools, categories, metrics: optional(analysis.activity) },
      processes,
      trajectory
    },
    diagnostics: diagnostics.concat(warnings),
    inferredModels: new Map(inferred)
  }
}

function resolveSource(item: { sourceRef?: SourceRef }, refs: SourceRef[]) {
  if (typeof item.sourceRef === 'number') item.sourceRef = refs[item.sourceRef - 1]
  optional(item)
}

// Read and search evidence includes commands that the audit view hides.
export function finishFiles(engine: Engine, refs: SourceRef[], processes: ProcessRun[]) {
  const run = engine.audit
  for (let i = 0; i < processes.length; i += 128) {
    const page = processes.slice(i, i + 128)
    const keep = run<number[][]>({
      detail: {
        shell: page.map((p) => ({
          context: {
            sequence: p.sequence,
            timestamp: p.timestamp,
            callId: p.callId,
            cwd: p.cwd,
            status: p.status,
            sourceRef: Math.floor(p.sequence)
          },
          dialect: p.analysis?.dialect ?? 'generic',
          argv: p.executionMode === 'argv',
          commands: p.analysis?.commands.map((c) => [c.id, c.normalizedName, c.category, c.raw]) ?? []
        }))
      }
    })
    for (const [j, p] of page.entries()) {
      const analysis = p.analysis
      if (analysis) analysis.commands = keep[j].map((n) => analysis.commands[n])
    }
  }
  const audit = run<FileAudit>({ detail: 'files' })
  for (const group of audit.reads) for (const read of group.occurrences) resolveSource(read, refs)
  for (const group of audit.changes) for (const patch of group.patches) resolveSource(patch, refs)
  for (const list of [audit.reads, audit.changes]) list.sort((a, b) => a.path.localeCompare(b.path))
  return audit
}
