import type * as Native from './contracts.js'
import { localDateKey as localDay } from './audit/grouping.js'
import type { TimelineFileOptions, TimelineFileSource, TimelineFileResult } from './timeline-batch.js'
export type {
  TimelineFileOptions,
  TimelineFileSource,
  TimelineFileResult,
  TimelineFileReport
} from './timeline-batch.js'
import { filter as baseFilter, key, page } from './database.js'
import { bind, limit, loadModule, type DetailJob } from './wasm.js'
import { check, combineSignals, createScheduler, inputError, pump } from './input.js'
import {
  SessionError,
  type Input,
  type Options,
  type Summary,
  type WasmSource,
  type PageOptions,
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
export interface StepActivity extends Native.StepActivity {}
export interface TurnTiming extends Native.TurnTiming {}
export interface Execution extends Native.Execution {}
export interface TimelineAnalysis extends Native.TimelineAnalysis {
  summary: Summary
  sizeBytes: number
}
export interface TimelineFile extends Omit<Native.TimelineFile, 'models' | 'samples' | 'turns'> {
  model?: string | null
  models: readonly string[]
  samples: readonly Native.TimelineSample[]
  turns: readonly (Native.TimelineTurn & { startedAt?: string; endedAt?: string })[]
}
export type SessionOrder = Native.SessionOrder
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
export interface TimelineMetrics extends Omit<Native.TimelineMetrics, 'daily'> {
  daily: Omit<Native.TimelineBucket, 'lastUsedAt'>[]
}
function instant(s?: string) {
  const n = s ? Date.parse(s) : NaN
  return Number.isFinite(n) ? n : undefined
}
// Custom decoders may supply cyclic objects. Inspect only ID fields and
// keep the same distinction between absent and unusable IDs as Rust.
function identifier(obj: Record<string, unknown>, key: 'session' | 'cell') {
  const first = obj[key + '_id'],
    other = obj[key + 'Id']
  if (first === undefined && other === undefined) return
  function valid(value: unknown) {
    if (typeof value === 'string') return value.trim() && value !== 'null' && value !== 'undefined'
    return Number.isSafeInteger(value)
  }
  const id = first ?? other
  if (id == null) return null
  if (!valid(id) || (first != null && other != null && (!valid(other) || String(first) !== String(other))))
    return ''
  return key + ':' + id
}
function handle(name: string, value: unknown) {
  if (value === undefined) return
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return ''
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const obj = value as Record<string, unknown>
  const session = identifier(obj, 'session'),
    cell = identifier(obj, 'cell')
  if (session == null && cell == null) return session === undefined && cell === undefined ? undefined : ''
  if (session == null) return cell
  if (cell == null) return session
  if (!session || !cell) return ''
  const leaf = name
    .trim()
    .toLowerCase()
    .split(/[.:/]|__/)
    .filter(Boolean)
    .at(-1)
  return leaf === 'wait' ? cell : leaf === 'write_stdin' ? session : ''
}
type HostRow = {
  timestamp?: string
  start?: string
  call?: string
  exec?: number
  input?: unknown
}

// The host owns its local calendar and custom callbacks. Keep their
// order stable without allocating a second set of point and usage objects.
function prepare(file: TimelineFile, { project, day = localDay }: TimelineOptions) {
  const projects = project ? [project(file.cwd), project()] : undefined
  const days: (string | undefined)[] = []
  const date = (t?: string | null) => days.push(t ? day(t) : undefined)
  for (const s of file.samples) {
    projects?.push(project!(s.cwd ?? file.cwd))
    date(s.timestamp)
  }
  for (const t of file.turns) {
    projects?.push(project!(t.cwd ?? file.cwd))
    date(t.startedAt ?? t.endedAt)
  }
  const startedMs = instant(file.startedAt ?? undefined)
  const endedMs = instant(file.endedAt ?? undefined)
  date(file.startedAt)
  date(file.endedAt)
  return { file, projects, days, startedMs, endedMs }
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
  // A partial upgrade must not silently drain plain steps without attaching
  // them to the activity log. Older readers use the complete legacy path.
  const native = exports.has('configure_activity_v2')
  const required = native
    ? ['begin_activity_v1', 'next_activity_steps_v1', 'timeline_v2']
    : ['begin_events', 'begin_v2']
  if (native && (Decoder || detail)) required.push('exec_v1')
  if (
    (!exports.has('timeline_v1') && !exports.has('timeline_v2')) ||
    required.some((name) => !exports.has(name))
  )
    throw new SessionError('WASM_INIT')
  const legacyModule = native ? undefined : await loadModule({})
  let store: ReturnType<typeof bind> | undefined = bind(module, {}, 'database')
  const life = new AbortController()
  function command<T>(message: unknown): T {
    if (!store) throw new SessionError('DISPOSED')
    return store.timeline<T>(message)
  }
  let adapter: ReturnType<typeof bind> | undefined
  function legacy() {
    return (adapter ??= bind(legacyModule!, {}, 'database'))
  }
  function insert(file: TimelineFile, signal?: AbortSignal) {
    const data = prepare(file, options)
    if (signal) check(signal)
    command<void>(legacyModule ? { put: legacy().timeline({ normalize: data }) } : { insert: data })
  }
  function validateFilter(filter: TimelineFilter) {
    const { dateFrom, dateTo } = filter
    for (const d of [dateFrom, dateTo])
      if (d !== undefined && typeof d !== 'string') throw new SessionError('RESOURCE_LIMIT')
    if (legacyModule && (dateFrom !== undefined || dateTo !== undefined))
      legacy().timeline({ dates: [dateFrom, dateTo] })
    return { ...baseFilter(filter), dateFrom, dateTo }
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
      active = false
    const controller = new AbortController()
    // Older readers own the input and ledger. Send their raw output pages
    // straight to the current activity engine, including provisional rows.
    let compat = legacyModule ? bind(legacyModule, {}, 'database') : undefined
    let decoder: import('./exec.js').ExecDecoder | undefined
    const patches: unknown[][] = []
    function flush() {
      if (patches.length) {
        ;(compat ?? parser!).timeline({ patch: patches })
        patches.length = 0
      }
    }
    function handleHost(row: unknown) {
      const { timestamp, start, exec, input, call } = row as HostRow
      const at = instant(start) ?? instant(timestamp)
      let calls
      if (exec !== undefined && typeof input === 'string') {
        if (decoder) decoder.project(input, exec)
        else if (options.decodeExec) {
          const batch = options.decodeExec(input, call ?? String(exec))
          if (batch.length) calls = batch.map((c) => [c.name, handle(c.name, c.input)])
        }
      }
      patches.push(calls ? [at, calls] : [at])
      if (patches.length >= 1024) flush()
    }
    function projectLegacy(data: Uint8Array, snapshot: boolean, steps: boolean) {
      if (steps) {
        const times = compat!.legacyPage<[number, string][]>(data, 4)
        if (times) compat!.timeline({ legacyTimes: times.map(([i, t]) => [i, instant(t)]) })
        return
      }
      const flags = Number(!!Decoder) | (snapshot ? 2 : 0)
      for (const row of compat!.legacyPage<HostRow[]>(data, flags) ?? []) handleHost(row)
    }
    let parser: ReturnType<typeof bind> | undefined = bind(
      module,
      opts,
      'events',
      handleHost,
      detail?.consume,
      compat ? projectLegacy : undefined
    )
    detail?.connect(parser)
    parser.configureActivity?.(+!!Decoder)
    if (Decoder) decoder = new Decoder(compat ?? parser, false)
    function release() {
      parser = undefined
      compat = undefined
      decoder = undefined
      patches.length = 0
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
          if (detail) {
            for (let page = reader.detailTimes(); page; page = reader.detailTimes(page)) {
              if (scheduler.due()) {
                await scheduler.pause()
                check(signal)
              }
            }
          } else
            for (let page = reader.nextSteps(); page; page = reader.nextSteps(page)) {
              steps.push(...page)
              if (scheduler.due()) {
                await scheduler.pause()
                check(signal)
              }
            }
          callbacks.onProgress?.(summary.bytesRead)
          check(signal)
          if (!store) throw new SessionError('DISPOSED')
          flush()
          const analysis = (compat ?? reader).timeline<Native.TimelineAnalysis>({
            complete: { detail: !!detail, live }
          })
          const answer = { ...analysis, summary, sizeBytes: size + scheduler.sourceBytes }
          if (live) {
            insert(timelineFile(opts.sourceId!, answer), signal)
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
          throw inputError(e)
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
          insert({ ...timelineFile(id, a), size: sizeBytes }, signal)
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
          (entry) => insert(entry, signal)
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
      insert(file)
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
      adapter = undefined
    }
  }
}
