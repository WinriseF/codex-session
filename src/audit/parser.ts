// Rust resolves graph links and trace order. Materialize each SDK object
// once; messages, tools and steps share the same source reference objects.
import type { DetailPage as Page, DetailSummary as Summary } from '../contracts.js'
import type { TimelineAnalysis } from '../timeline.js'
import type { bind } from '../wasm.js'
import { SessionError } from '../types.js'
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

const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })

/** @internal Decode the borrowed page before the next call can grow WASM memory. */
export function readTextPage(engine: Engine): Page | undefined {
  const view = engine.detailPage()
  if (!view) return
  try {
    return decodePage(view)
  } catch {
    throw new SessionError('WASM_RUNTIME')
  }
}

// Only actual strings have a body. Missing and null fields stay distinct.
function decodePage(view: DataView) {
  if (view.byteLength < 4) throw new SessionError('WASM_RUNTIME')
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  const end = view.getUint32(0, true)
  if (end < 4 || end >= bytes.length) throw new SessionError('WASM_RUNTIME')
  const page = JSON.parse(decoder.decode(bytes.subarray(end))) as Page
  let pos = 4
  function text() {
    if (pos + 4 > end) throw new SessionError('WASM_RUNTIME')
    const length = view.getUint32(pos, true)
    pos += 4
    if (pos + length > end) throw new SessionError('WASM_RUNTIME')
    const start = pos
    pos += length
    return decoder.decode(bytes.subarray(start, pos))
  }
  if ('processes' in page) {
    for (const row of page.processes) {
      row.command = text()
      if (row.output != null) row.output = text()
    }
  } else if ('trace' in page) {
    for (const row of page.trace) row.preview = text()
  }
  if (pos !== end) throw new SessionError('WASM_RUNTIME')
  return page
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
  // Separate UTF-8 bodies reduce renderer RSS. In Node the original JSON
  // pages have the lower process peak on the same large detail input.
  const readPage =
    typeof process !== 'undefined' && process.versions?.node
      ? () => run<Page>({ detail: 'page' })
      : () => readTextPage(engine)
  for (let page = readPage(); page; page = readPage()) {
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
