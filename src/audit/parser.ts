// Rust resolves graph links and trace order. Materialize each SDK object
// once; messages, tools and steps share the same source reference objects.
import type { DetailPage as Page, DetailSummary as Summary } from '../contracts.js'
import type { TimelineAnalysis } from '../timeline.js'
import type { bind } from '../wasm.js'
import type {
  FileAudit,
  ParseDiagnostic,
  ProcessRun,
  RequestActivity,
  SourceRef,
  ToolActivity,
  TraceEvent,
  TokenUsageSample
} from './types.js'

type Engine = ReturnType<typeof bind>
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
  engine: Engine,
  shell: boolean
) {
  const run = engine.audit
  const { categories, coverage, diagnostics, inferred, meta, tokenUsage, turns, warnings } = run<Summary>({
    detail: { finish: shell }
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
        const token = linked(sample, refs)
        samples.push(token)
        requests.push(
          Object.assign(optional(request), {
            toolCallIds: request.toolCallIds.map((n) => tools[n].id),
            sourceRef: token.sourceRef
          })
        )
      }
    } else
      for (const e of page.trace) {
        const { tool: index, step, stored, parentId, ...fields } = e
        const tool = index === undefined ? undefined : tools[index]
        const event: TraceEvent = Object.assign(optional(fields), {
          refs: tool?.sourceRefs ?? fields.refs.map(ref)
        })
        if (tool) {
          if (stored) event.resolvedInput = restored.get(stored)
          event.tool = tool
          event.parentId = parentId
        } else if (step !== undefined) event.step = requests[step]
        trajectory.push(event)
      }
  }
  restored.clear()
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
    diagnostics: [...diagnostics, ...warnings].map((d): ParseDiagnostic => linked(d, refs)),
    coverage,
    inferredModels: new Map(inferred)
  }
}

function linked<T extends { sourceRef: number }>(
  item: T,
  refs: SourceRef[]
): Omit<WithoutNull<T>, 'sourceRef'> & { sourceRef: SourceRef } {
  return Object.assign(optional(item), { sourceRef: refs[item.sourceRef - 1] })
}

function resolveSource(item: { sourceRef?: SourceRef }, refs: SourceRef[]) {
  if (typeof item.sourceRef === 'number') item.sourceRef = refs[item.sourceRef - 1]
  optional(item)
}

export function finishFiles(engine: Engine, refs: SourceRef[], diagnostics: ParseDiagnostic[]) {
  const [fileAudit, notices, commandStats] = engine.audit<
    [FileAudit, ParseDiagnostic[], import('../contracts.js').CommandStats]
  >({ detail: 'files' })
  for (const notice of notices) {
    resolveSource(notice, refs)
    diagnostics.push(notice)
  }
  for (const group of fileAudit.reads) for (const read of group.occurrences) resolveSource(read, refs)
  for (const group of fileAudit.changes) for (const patch of group.patches) resolveSource(patch, refs)
  for (const list of [fileAudit.reads, fileAudit.changes]) list.sort((a, b) => a.path.localeCompare(b.path))
  return { fileAudit, commandStats }
}
