import { localDateKey as localDay, normalizeProjectKey as projectKey } from './audit/grouping.js'
import type { TimelineFileOptions, TimelineFileSource, TimelineFileResult } from './timeline-batch.js'
export type {
  TimelineFileOptions,
  TimelineFileSource,
  TimelineFileResult,
  TimelineFileReport
} from './timeline-batch.js'
import { resultHandles, printedAlias, printedSessions, type Alias } from './tool-handles.js'
import { filter as baseFilter, key, page } from './database.js'
import { bind, limit, loadModule, type DetailJob } from './wasm.js'
import { check, combineSignals, createScheduler, pump } from './input.js'
import {
  SessionError,
  type Counts,
  type Input,
  type Options,
  type Summary,
  type WasmSource,
  type Location,
  type PageOptions,
  type DatabaseMetrics,
  type DatabaseSource,
  type ManyOptions,
  type DatabaseFilter
} from './types.js'

type ToolCall = { name: string; input?: unknown }
export interface TimelineOptions {
  wasm?: WasmSource
  /** Static analysis only. Never execute source taken from a log. */
  decodeExec?: false | ((source: string, id: string) => readonly ToolCall[])
  day?: (timestamp: string) => string | undefined
  project?: (cwd?: string | null) => string
}
export interface StepActivity {
  spanMs: number | null
  toolCallCount: number
  toolExecutionCount: number
  timedToolExecutionCount: number
  toolDurationMs: number
}
export interface TurnTiming {
  id: string
  start: number | null
  first: number | null
  end: number | null
  firstResponseLatencyMs: number | null
  firstResponseSource: 'recorded' | 'correlated' | null
  durationMs: number | null
  durationSource: 'recorded' | 'correlated' | null
  model: string | null
  cwd: string | null
  requestCount: number
  outputTokens: number
}
export interface Execution {
  callId: string | null
  turnId: string | null
  names: string[]
  sourceRefs: Location[]
  start: number | null
  end: number | null
  durationMs: number | null
  durationSource: 'recorded' | 'correlated' | null
}
export interface TimelineAnalysis {
  activity: TimelineMetrics['activity']
  performance: TimelineMetrics['performance']
  summary: Summary
  requests: StepActivity[]
  executions: Execution[]
  turns: TurnTiming[]
  unlinkedResults: number
  unlinkedContinuations: number
  toolDurationMs: number
  observedToolMs: number
  truncatedFields: number
  execCount: number
  opaqueExecs: number
  partialExecs: number
  sizeBytes: number
}
type Usage = Omit<Counts, 'visibleOutput'>
export interface TimelineFile {
  id: string
  size: number
  cwd?: string | null
  startedAt?: string | null
  endedAt?: string | null
  model?: string | null
  models: readonly string[]
  total?: number | null
  samples: readonly (Usage &
    Omit<StepActivity, 'spanMs'> & {
      spanMs?: number | null
      model?: string | null
      cwd?: string | null
      timestamp?: string | null
    })[]
  turns: readonly {
    model?: string | null
    cwd?: string | null
    startedAt?: string
    endedAt?: string
    firstResponseLatencyMs?: number
    durationMs?: number
    requestCount: number
    outputTokens: number
  }[]
}
export type SessionOrder = 'largest' | 'smallest' | 'newest' | 'oldest' | 'tokens' | 'duration' | 'steps'
export interface TimelineFilter extends DatabaseFilter {
  dateFrom?: string
  dateTo?: string
}
export interface TimelineImport {
  sourceId: string
  sizeBytes: number
  bytesRead: number
  recordCount: number
  invalidRecords: number
  stepCount: number
  turnCount: number
  truncatedFields: number
  execCount: number
  opaqueExecs: number
  partialExecs: number
  unlinkedResults: number
  unlinkedContinuations: number
  complete: boolean
}
export interface TimelineMetrics {
  storage: DatabaseMetrics['storage']
  sourceIds: string[]
  total: Counts
  unallocatedTokens: number
  activeDays: number
  cacheRate: number | null
  outputPerStep: number | null
  projects: (Counts & { key: string; sessionCount: number; unallocated: number; lastUsedAt: string | null })[]
  daily: (Counts & { key: string; sessionCount: number; unallocated: number })[]
  fileProjects: { key: string; count: number; bytes: number }[]
  activity: {
    requestCount: number
    reasoningOutputTokens: number
    visibleOutputTokens: number
    reasoningShareOfOutput: number | null
    toolRequestCount: number
    toolRequestRate: number | null
    logicalToolCallCount: number
    toolExecutionCount: number
    timedToolExecutionCount: number
    toolDurationMs: number
    toolTimeCoverage: number | null
    observedDurationMs: number
    toolTimeShare: number | null
    nonToolDurationMs: number
  }
  performance: {
    turnCount: number
    firstResponseCount: number
    completedTurnCount: number
    requestCount: number
    outputTokens: number
    firstResponseAverageMs: number | null
    firstResponseP50Ms: number | null
    firstResponseP95Ms: number | null
    averageTurnDurationMs: number | null
    outputTokensPerSecond: number | null
  }
}
type Row = { source: Location; timestamp?: string; kind: string; payload: Record<string, unknown> }
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
const text = (v: unknown) => (typeof v === 'string' ? v : undefined)
const positive = (v: unknown) =>
  typeof v === 'number' && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : undefined
function instant(s?: string) {
  const n = s ? Date.parse(s) : NaN
  return Number.isFinite(n) ? n : undefined
}
function identifier(obj: Record<string, unknown>, key: 'session' | 'cell') {
  const id = obj[key + '_id'] ?? obj[key + 'Id']
  if ((typeof id === 'string' && id) || typeof id === 'number') return key + ':' + id
}
function handle(value: unknown) {
  let v = value
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      v = JSON.parse(value)
    } catch {}
  }
  const obj = object(v)
  return identifier(obj, 'session') ?? identifier(obj, 'cell')
}
function result(p: Record<string, unknown>, alias?: Alias, projected?: string) {
  const out = p.output ?? p.result
  const data = object(out)
  const body = text(out) ?? text(data.text) ?? text(data.output) ?? ''
  const seconds =
    [p, data, object(data.data), object(data.result), object(data.output)]
      .map((v) => positive(v.wall_time_seconds ?? v.wallTimeSeconds))
      .find((v) => v !== undefined) ??
    positive(Number(body.match(/(?:^|\n)Wall time\s*:?\s+([0-9]+(?:\.[0-9]+)?)\s+seconds?\b/i)?.[1]))
  const ids = resultHandles(body, alias, data._numericTail === true && !data._truncated)
  const cell =
    identifier(p, 'cell') ?? identifier(data, 'cell') ?? (ids.cellId ? 'cell:' + ids.cellId : undefined)
  const linked =
    identifier(p, 'session') ??
    identifier(data, 'session') ??
    (ids.sessionId ? 'session:' + ids.sessionId : projected ? 'session:' + projected : undefined)
  const running =
    data.exit_code === undefined &&
    data.exitCode === undefined &&
    data.status !== 'failed' &&
    Boolean(linked || cell || data.status === 'running' || /process running|script running/i.test(body)) &&
    !/(?:exit[_ ]code|exited with code)["'=:\s]+-?\d+/i.test(body)
  return {
    running,
    duration: seconds === undefined ? undefined : positive(seconds * 1000),
    cell,
    sessions: ids.sessions?.map((id) => 'session:' + id),
    handle: linked
  }
}
// Rust retains locations, timing and graph evidence. Resolve only host
// dates, static JavaScript calls and printed JSON whose key order matters.
type HostRow = {
  source?: Location
  timestamp?: string
  start?: string
  call?: string
  exec?: number
  memo?: boolean
  input?: unknown
  result?: boolean
  duration?: number
  truncated?: boolean
  printed?: string[]
  tail?: string
  numeric?: boolean
  canRun?: boolean
  invalidId?: boolean
}
function activityPatch(
  row: HostRow,
  decode: Parameters<typeof evidence>[1],
  stats: Parameters<typeof evidence>[2],
  decoder?: import('./exec.js').ExecDecoder,
  detail?: DetailJob
) {
  const at = instant(row.start) ?? instant(row.timestamp)
  if (row.truncated) stats.truncatedFields++
  if (detail && row.duration !== undefined) detail.recordTiming(row.source!.sequence, row.duration)
  if (row.result) {
    const alias = row.call ? decoder?.takeAlias(row.call) : undefined
    const sessions = row.printed ? printedSessions(row.printed.join('\n')) : undefined
    const key = alias === 'outputThenId' ? (row.numeric ? 'number' : undefined) : alias
    const id =
      (sessions?.length === 1 && !row.invalidId ? sessions[0] : undefined) ??
      (row.tail && key ? printedAlias(row.tail, key) : undefined) ??
      detail?.sessionAt(row.source!.sequence)
    return id || sessions ? [at, null, id || null, sessions, !!row.canRun] : [at]
  }
  if (row.exec !== undefined) {
    stats.execCount++
    const batch = row.memo
      ? detail?.execAt(row.exec)
      : typeof row.input === 'string'
        ? decode(row.input, row.call ?? String(row.exec), row.exec)
        : undefined
    if (batch?.calls.length) {
      if (batch.partial) stats.partialExecs++
      return [at, batch.calls.map((c) => [c.name, handle(c.input)])]
    }
    if (!batch?.toolFree) stats.opaqueExecs++
  }
  const link = row.input === undefined ? undefined : handle(row.input)
  return link ? [at, null, link] : [at]
}

// Compatibility adapter for a caller-supplied pre-projection WASM module.
function evidence(
  row: Row,
  decode: (
    source: string,
    id: string,
    sequence: number
  ) => { calls: readonly ToolCall[]; toolFree?: boolean; partial?: boolean } | undefined,
  stats: Pick<TimelineAnalysis, 'truncatedFields' | 'execCount' | 'opaqueExecs' | 'partialExecs'>,
  decoder?: import('./exec.js').ExecDecoder,
  detail?: DetailJob
) {
  const p = object(row.payload)
  const type = text(p.type) ?? ''
  const base = { source: row.source, turn: text(p.turn_id), at: instant(row.timestamp) }
  if (row.kind === 'turn_context') return { ...base, kind: 'context', cwd: text(p.cwd), model: text(p.model) }
  if (row.kind === 'event_msg') {
    switch (type) {
      case 'user_message':
        return { ...base, kind: 'userMessage' }
      case 'agent_message':
        return { ...base, kind: 'assistant' }
      case 'task_started':
        return { ...base, kind: 'start', at: instant(text(p.started_at)) ?? base.at }
      case 'turn_aborted':
      case 'task_complete':
        return {
          ...base,
          kind: 'end',
          first: positive(p.time_to_first_token_ms),
          duration: positive(p.duration_ms)
        }
      default: {
        const d = object(p.duration)
        const secs = positive(d.secs),
          nanos = positive(d.nanos)
        return {
          ...base,
          kind: 'toolEnd',
          call: text(p.call_id),
          names: [type.replace(/_end$/, '')],
          web: type === 'web_search_end',
          duration:
            secs === undefined && nanos === undefined
              ? undefined
              : positive((secs ?? 0) * 1000 + (nanos ?? 0) / 1e6)
        }
      }
    }
  }
  if (type === 'message')
    return p.role === 'assistant' || p.role === 'user' ? { ...base, kind: p.role } : undefined
  const call = text(p.call_id) ?? text(p.id)
  if (p._truncated || object(p.output)._truncated || object(p.result)._truncated) stats.truncatedFields++
  if (type.endsWith('_output'))
    return {
      ...base,
      kind: 'result',
      call,
      ...result(p, call ? decoder?.takeAlias(call) : undefined, detail?.sessionAt(row.source.sequence))
    }
  const name = text(p.name) ?? type
  const input = p.arguments ?? p.input ?? p.params
  let calls: readonly ToolCall[] = [{ name, input }]
  if (type === 'custom_tool_call' && name.toLowerCase() === 'exec') {
    stats.execCount++
    const batch =
      typeof input === 'string'
        ? decode(input, call ?? String(row.source.sequence), row.source.sequence)
        : undefined
    if (batch?.calls.length) {
      calls = batch.calls
      if (batch.partial) stats.partialExecs++
    } else if (!batch?.toolFree) stats.opaqueExecs++
  }
  return {
    ...base,
    kind: 'call',
    call,
    web: type === 'web_search_call',
    calls: calls.map((c) => [c.name, handle(c.input)])
  }
}

function prepare(file: TimelineFile, options: TimelineOptions) {
  const project = options.project ?? projectKey
  const day = (s?: string | null) => (s ? (options.day ?? localDay)(s) : undefined)
  const root = project(file.cwd)
  const unknown = project()
  const samples = file.samples.map((s) => {
    const key = project(s.cwd ?? file.cwd)
    const {
      spanMs,
      toolCallCount,
      toolExecutionCount,
      timedToolExecutionCount,
      toolDurationMs,
      timestamp,
      model,
      cwd: _,
      ...usage
    } = s
    return {
      day: day(timestamp),
      project: key,
      model,
      timestamp,
      usage: { ...usage, visibleOutput: Math.max(0, usage.output - usage.reasoningOutput) },
      activity: { spanMs, toolCallCount, toolExecutionCount, timedToolExecutionCount, toolDurationMs }
    }
  })
  const turns = file.turns.map((t) => ({
    project: project(t.cwd ?? file.cwd),
    day: day(t.startedAt ?? t.endedAt),
    // The file-level model is a display hint, not evidence for an individual turn.
    model: t.model,
    firstResponseLatencyMs: t.firstResponseLatencyMs,
    durationMs: t.durationMs,
    requestCount: t.requestCount,
    outputTokens: t.outputTokens
  }))
  return {
    id: file.id,
    size: file.size,
    project: root,
    unknown,
    startedMs: instant(file.startedAt ?? undefined),
    endedMs: instant(file.endedAt ?? undefined),
    start: day(file.startedAt),
    end: day(file.endedAt),
    last: file.endedAt ?? file.startedAt,
    total: file.total,
    models: file.models,
    samples,
    turns
  }
}

const iso = (ms: number | null) => (ms === null ? undefined : new Date(ms).toISOString())
export function timelineFile(id: string, result: TimelineAnalysis): TimelineFile {
  const { summary, requests, turns, sizeBytes } = result
  const { meta, tokenUsage } = summary
  const models = meta.turnModelIndices?.map((i) => meta.models[i]) ?? meta.models
  return {
    id,
    size: sizeBytes,
    cwd: meta.cwd,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    model: models.at(-1),
    models,
    total: tokenUsage.total?.total,
    samples: tokenUsage.steps.map((s, i) => ({
      ...s.usage,
      ...requests[i],
      timestamp: s.timestamp,
      cwd: s.cwd,
      model: s.model
    })),
    turns: turns.map((t) => ({
      startedAt: iso(t.start),
      endedAt: iso(t.end),
      cwd: t.cwd,
      model: t.model,
      requestCount: t.requestCount,
      outputTokens: t.outputTokens,
      firstResponseLatencyMs: t.firstResponseLatencyMs ?? undefined,
      durationMs: t.durationMs ?? undefined
    }))
  }
}

/** @internal */
export function timelineReport(id: string, a: TimelineAnalysis, sizeBytes: number): TimelineImport {
  const { bytesRead, recordCount, invalidRecords, tokenUsage } = a.summary
  const { truncatedFields, execCount, opaqueExecs, unlinkedResults, unlinkedContinuations } = a
  return {
    sourceId: id,
    sizeBytes,
    bytesRead,
    recordCount,
    invalidRecords,
    stepCount: a.requests.length,
    turnCount: a.turns.length,
    truncatedFields,
    execCount,
    opaqueExecs,
    partialExecs: a.partialExecs,
    unlinkedResults,
    unlinkedContinuations,
    complete: tokenUsage.complete
  }
}

function validateFilter(filter: TimelineFilter) {
  for (const d of [filter.dateFrom, filter.dateTo])
    if (
      d !== undefined &&
      (typeof d !== 'string' ||
        !/^\d{4}-\d\d-\d\d$/.test(d) ||
        !Number.isFinite(Date.parse(d)) ||
        new Date(d).toISOString().slice(0, 10) !== d)
    )
      throw new SessionError('RESOURCE_LIMIT')

  if (filter.dateFrom && filter.dateTo && filter.dateFrom > filter.dateTo)
    throw new SessionError('RESOURCE_LIMIT')
  return { ...baseFilter(filter), dateFrom: filter.dateFrom, dateTo: filter.dateTo }
}

/** Keep the index in one Worker. Analysis and cache restoration share the same query path. */
export async function createTimeline(options: TimelineOptions = {}) {
  return openTimeline(options)
}

/** @internal The audit entry consumes detail headers during timeline analysis. */
export async function openTimeline(options: TimelineOptions, detail?: DetailJob) {
  const module = await loadModule(options, true)
  let Decoder: typeof import('./exec.js').ExecDecoder | undefined
  if (!detail && options.decodeExec === undefined) {
    try {
      Decoder = (await import('./exec.js')).ExecDecoder
    } catch {
      throw new SessionError('WASM_INIT')
    }
  }
  const exports = new Set(
    WebAssembly.Module.exports(module)
      .filter((e) => e.kind === 'function')
      .map((e) => e.name)
  )
  if ((!exports.has('timeline_v1') && !exports.has('timeline_v2')) || !exports.has('begin_events'))
    throw new SessionError('WASM_INIT')
  const legacyDecoder = Decoder && !exports.has('exec_v1') ? await loadModule({}) : undefined
  let store: ReturnType<typeof bind> | undefined = bind(module, {}, 'database')
  const life = new AbortController()
  function command<T>(message: unknown): T {
    if (!store) throw new SessionError('DISPOSED')
    return store.timeline<T>(message)
  }
  let writing = false
  function writable() {
    if (!store) throw new SessionError('DISPOSED')
    if (writing) throw new SessionError('ENGINE_BUSY')
  }
  function stream(opts: Omit<Options, 'includeInspection'>, live = false) {
    if (!store) throw new SessionError('DISPOSED')
    let offset = 0,
      size = 0,
      published = false,
      active = false,
      weight = 0
    const controller = new AbortController()
    const events: string[] = []
    // One-shot readers own the staging instance. Live tails must still be
    // able to undo the last provisional record and replay earlier evidence.
    const nativeEvents = exports.has('begin_activity_v1')
    const patches: unknown[][] = []
    function flush() {
      if (patches.length) {
        parser!.timeline({ patch: patches })
        patches.length = 0
      }
    }
    const nativeSteps = exports.has('next_activity_steps_v1')
    const stage = !live && exports.has('timeline_v2')
    let staged = 0
    let decoder: import('./exec.js').ExecDecoder | undefined
    const decode = (source: string, id: string, sequence: number) => {
      if (detail) return detail.execAt(sequence)
      if (options.decodeExec) return { calls: options.decodeExec(source, id) }
      return decoder?.decode(source, id)
    }
    const stats = { truncatedFields: 0, execCount: 0, opaqueExecs: 0, partialExecs: 0 }
    let parser: ReturnType<typeof bind> | undefined = bind(
      module,
      opts,
      'events',
      (row) => {
        if (nativeEvents) {
          patches.push(activityPatch(row as HostRow, decode, stats, decoder, detail))
          if (patches.length >= 1024) flush()
          return
        }
        const event = evidence(row as Row, decode, stats, decoder, detail)
        if (event) {
          // Reuse evidence from the bounded Rust projection. Arbitrary nested
          // metadata in a tool response may describe a different operation.
          if (
            detail &&
            (event.kind === 'toolEnd' || event.kind === 'result') &&
            'duration' in event &&
            event.duration !== undefined
          )
            detail.recordTiming(event.source.sequence, event.duration)
          const encoded = JSON.stringify(event)
          weight += encoded.length
          if (weight > 48 * 1024 ** 2) throw new SessionError('RESOURCE_LIMIT')
          if (stage && events.length === 1024) {
            parser!.eventPage(events)
            staged += events.length
            events.length = 0
          }
          events.push(encoded)
        }
        if (staged + events.length > 250000) throw new SessionError('RESOURCE_LIMIT')
      },
      detail?.consume
    )
    if (Decoder) decoder = new Decoder(legacyDecoder ? bind(legacyDecoder, {}, 'database') : parser, false)
    function release() {
      parser = undefined
      decoder = undefined
      patches.length = 0
      events.length = 0
      life.signal.removeEventListener('abort', release)
    }
    if (live) life.signal.addEventListener('abort', release, { once: true })
    return {
      get bytesRead() {
        return offset
      },
      dispose() {
        controller.abort()
        release()
      },
      async append(expected: number, input: Input, callbacks: Pick<Options, 'signal' | 'onProgress'> = {}) {
        const reader = parser
        if (!store || !reader || controller.signal.aborted) throw new SessionError('DISPOSED')
        if (live) writable()
        if (active) throw new SessionError('ENGINE_BUSY')
        if (expected !== offset) throw new SessionError('OFFSET_MISMATCH')
        const signal = combineSignals(AbortSignal.any([life.signal, controller.signal]), callbacks.signal)
        check(signal)
        active = true
        if (live) writing = true
        const scheduler = createScheduler(offset)
        try {
          for await (const _ of pump(input, signal, reader, scheduler, callbacks.onProgress))
            throw new SessionError('WASM_RUNTIME')
          // Snapshot may provisionally finish an unterminated line. Its
          // evidence participates in this answer only, never the next suffix.
          const count = events.length,
            priorWeight = weight,
            prior = { ...stats }
          const saved = decoder
          if (live) decoder = decoder?.fork()
          const summary = reader.feed(undefined, live)
          decoder = saved
          if (live && !summary) {
            // Appending to the first unterminated record can invalidate the
            // only provisional summary. A failed read never reaches this point.
            callbacks.onProgress?.(scheduler.bytesRead)
            check(signal)
            if (published) command<boolean>({ remove: opts.sourceId })
            published = false
            offset = scheduler.bytesRead
            size += scheduler.sourceBytes
            return null
          }
          if (!summary || Array.isArray(summary) || !('tokenUsage' in summary))
            throw new SessionError('WASM_RUNTIME')
          if (opts.sourceId !== undefined) summary.sourceId = opts.sourceId
          const steps = summary.tokenUsage.steps
          for (let page = reader.nextSteps(); page; page = reader.nextSteps(page)) {
            steps.push(...page)
            if (scheduler.due()) {
              await scheduler.pause()
              check(signal)
            }
          }
          callbacks.onProgress?.(summary.bytesRead)
          check(signal)
          const samples = nativeSteps
            ? undefined
            : steps.map((s) => ({
                sequence: s.sourceRef.sequence,
                turn: s.turnId,
                at: instant(s.timestamp ?? undefined),
                cwd: s.cwd,
                model: s.model,
                reasoning: s.usage.reasoningOutput,
                output: s.usage.output
              }))
          if (!store) throw new SessionError('DISPOSED')
          if (nativeEvents) flush()
          type Analysis = Omit<
            TimelineAnalysis,
            'summary' | 'sizeBytes' | 'truncatedFields' | 'execCount' | 'opaqueExecs' | 'partialExecs'
          >
          const analysis = nativeEvents
            ? reader.timeline<Analysis>({ complete: { detail: !!detail, live } })
            : (stage || nativeSteps ? reader : store).analyzeEvents<Analysis>(events, samples, !!detail)
          const answer = { ...analysis, ...stats, summary, sizeBytes: size + scheduler.sourceBytes }
          if (live) {
            events.length = count
            weight = priorWeight
            Object.assign(stats, prior)
            const file = prepare(timelineFile(opts.sourceId!, answer), options)
            check(signal)
            command<void>({ put: file })
            published = true
          }
          size = answer.sizeBytes
          offset = scheduler.bytesRead
          // A one-shot detail import can reuse the reader's linear memory
          // after all events, steps and the summary have been consumed.
          if (detail && !live) detail.completed = reader
          return answer
        } catch (e) {
          release()
          if (e instanceof SessionError) throw e
          throw new SessionError(e instanceof WebAssembly.RuntimeError ? 'WASM_RUNTIME' : 'INPUT_READ')
        } finally {
          if (live) writing = false
          active = false
        }
      }
    }
  }
  return {
    async analyze(input: Input, opts: Omit<Options, 'includeInspection'> = {}): Promise<TimelineAnalysis> {
      const value = await stream(opts).append(0, input, opts)
      if (!value) throw new SessionError('NO_CODEX_RECORDS')
      return value
    },
    /** Read sources serially. Each successful file replaces its previous revision atomically. */
    async import(
      sources: readonly DatabaseSource[],
      opts: Pick<ManyOptions, 'signal' | 'onProgress' | 'maxSamples' | 'maxDiagnostics'> = {}
    ): Promise<TimelineImport[]> {
      writable()
      const signal = combineSignals(life.signal, opts.signal)
      writing = true
      const reports: TimelineImport[] = []
      try {
        check(signal)
        for (const [index, source] of sources.entries()) {
          check(signal)
          const id = key(source.sourceId)
          if (source.sizeBytes !== undefined) limit(source.sizeBytes, Number.MAX_SAFE_INTEGER)
          const input = typeof source.input === 'function' ? source.input(signal) : source.input
          const a = await stream({
            sourceId: id,
            maxDiagnostics: opts.maxDiagnostics,
            maxSamples: opts.maxSamples
          }).append(0, input, { signal, onProgress: (n) => opts.onProgress?.(index, n) })
          if (!a) throw new SessionError('NO_CODEX_RECORDS')
          const sizeBytes = source.sizeBytes ?? a.sizeBytes
          const file = prepare({ ...timelineFile(id, a), size: sizeBytes }, options)
          check(signal)
          command<void>({ put: file })
          reports.push(timelineReport(id, a, sizeBytes))
        }
        return reports
      } catch (e) {
        if (e instanceof SessionError) throw e
        throw new SessionError('INPUT_READ')
      } finally {
        writing = false
      }
    },
    /** Independent Blob imports. Successful entries commit in completion order. */
    async importFiles(
      sources: readonly TimelineFileSource[],
      opts: TimelineFileOptions = {}
    ): Promise<TimelineFileResult[]> {
      writable()
      const signal = combineSignals(life.signal, opts.signal)
      writing = true
      try {
        check(signal)
        const { importFiles, compact } = await import('./timeline-batch.js')
        return await importFiles(
          sources,
          opts,
          signal,
          module,
          typeof options.decodeExec === 'function' ? undefined : options.decodeExec !== false,
          async ({ id, input, options }, onProgress, signal) => {
            const a = await stream({ sourceId: id, ...options }).append(0, input, { signal, onProgress })
            if (!a) throw new SessionError('NO_CODEX_RECORDS')
            return compact(id, a)
          },
          (entry) => {
            const file = prepare(entry, options)
            check(signal)
            command<void>({ put: file })
          }
        )
      } catch (error) {
        if (error instanceof SessionError) throw error
        throw new SessionError('INPUT_READ')
      } finally {
        writing = false
      }
    },
    follow(sourceId: string, opts: Pick<Options, 'maxSamples' | 'maxDiagnostics'> = {}) {
      key(sourceId)
      return stream({ ...opts, sourceId }, true)
    },
    put(file: TimelineFile) {
      writable()
      key(file.id)
      command<void>({ put: prepare(file, options) })
    },
    query(filter: TimelineFilter = {}) {
      return command<TimelineMetrics>({ query: validateFilter(filter) })
    },
    storageRanking(options: TimelineFilter & PageOptions & { order?: SessionOrder } = {}) {
      return command<{ sourceId: string; sizeBytes: number }[]>({
        ranking: { order: options.order ?? 'largest', filter: validateFilter(options), ...page(options, 10) }
      })
    },
    remove(id: string) {
      writable()
      return command<boolean>({ remove: key(id) })
    },
    clear() {
      writable()
      command<void>('clear')
    },
    dispose() {
      life.abort()
      store = undefined
    }
  }
}
