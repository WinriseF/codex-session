import { bind, limit, limits, loadModule } from './wasm.js'
import {
  check,
  combineSignals,
  createScheduler,
  inputError,
  pump,
  readRange,
  decodeInput as decoded
} from './input.js'
import {
  SessionError,
  type Batch,
  type Engine,
  type Input,
  type IndexRecord,
  type Options,
  type TraceReport,
  type ManyOptions,
  type SessionInput,
  type SessionResult,
  type SessionTail,
  type Inspection,
  type Summary,
  type WasmSource
} from './types.js'
export * from './types.js'
export type * from './timeline.js'
export { createTimeline, timelineFile } from './timeline.js'
export * from './archive.js'
export { conversationPages, type ConversationPage, type ConversationMessage } from './audit/conversation.js'
export { compact as timelineSnapshot } from './timeline-batch.js'
export function decodeInput(
  input: Input,
  options?: { signal?: AbortSignal }
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  return decoded(input, options)
}
export { createSessionDatabase } from './database.js'

export async function createEngine(options: { wasm?: WasmSource } = {}): Promise<Engine> {
  return makeEngine(await loadModule(options))
}

interface TailState {
  bytesRead: number
  binding?: ReturnType<typeof bind>
}

function createRunner(module: WebAssembly.Module, tail?: TailState) {
  let active = false
  const lifetime = new AbortController()

  const taskSignal = (options: Options) => combineSignals(lifetime.signal, options.signal)

  function dispose() {
    lifetime.abort()
    if (tail) tail.binding = undefined
  }

  // Only an explicit append-only session may retain an instance between calls.
  async function* run(
    input: Input,
    options: Options,
    mode: 'summary' | 'inspect' | 'index',
    signal = taskSignal(options)
  ): AsyncGenerator<Batch, Summary | Inspection | undefined> {
    if (lifetime.signal.aborted) throw new SessionError('DISPOSED')
    if (active) throw new SessionError('ENGINE_BUSY')
    check(signal)
    active = true
    try {
      const task = tail?.binding ?? bind(module, options, tail ? 'tail' : mode)
      if (tail) tail.binding = task
      const { feed, nextSteps } = task
      const identity = options.sourceId === undefined ? {} : { sourceId: options.sourceId }
      const scheduler = createScheduler(tail?.bytesRead)
      for await (const records of pump(input, signal, task, scheduler, options.onProgress)) {
        yield { ...identity, records }
        check(signal)
      }
      check(signal)
      const result = feed()
      if (result && !Array.isArray(result) && 'tokenUsage' in result) {
        for (let page = nextSteps(); page; page = nextSteps()) {
          result.tokenUsage.steps.push(...page)
          if (scheduler.due()) {
            await scheduler.pause()
            check(signal)
          }
        }
      }
      const { bytesRead } = scheduler
      options.onProgress?.(bytesRead)
      check(signal)
      if (tail) tail.bytesRead = bytesRead
      if (Array.isArray(result)) yield { ...identity, records: result }
      else if (result) return Object.assign(result, identity)
      return undefined
    } catch (error) {
      // A failing source may already have supplied a partial suffix. Never
      // permit a retry on an instance whose committed offset is uncertain.
      if (tail) dispose()
      throw inputError(error)
    } finally {
      active = false
    }
  }

  return { run, taskSignal, dispose }
}

function makeEngine(module: WebAssembly.Module): Engine {
  const { run, taskSignal, dispose } = createRunner(module)
  return {
    async inspect(input, options = {}) {
      const result = await run(input, options, 'inspect').next()
      if (!result.done || !result.value || !('inventory' in result.value))
        throw new SessionError('WASM_RUNTIME')
      return result.value
    },
    async summarize(input, options = {}) {
      const result = await run(input, options, 'summary').next()
      if (!result.done || !result.value || !('tokenUsage' in result.value))
        throw new SessionError('WASM_RUNTIME')
      return result.value
    },
    async *scan(input, options = {}) {
      const signal = taskSignal(options)
      const task = run(input, options, 'index', signal)
      // A suspended yield cannot observe abort until the consumer resumes.
      // Close the inner task independently to release its reader and WASM state.
      const stop = () => {
        void task.return(undefined).catch(() => {})
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        for await (const batch of task) {
          check(signal)
          yield batch
        }
        check(signal)
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
    dispose
  }
}

/** Append only when the caller can guarantee the old prefix is unchanged. */
export async function createSessionTail(
  options: Pick<Options, 'sourceId' | 'maxSamples' | 'maxDiagnostics' | 'includeInspection'> & {
    wasm?: WasmSource
  } = {}
): Promise<SessionTail> {
  const module = await loadModule(options, true)
  const tail: TailState = { bytesRead: 0 }
  const { run, dispose } = createRunner(module, tail)
  const { sourceId, maxSamples, maxDiagnostics, includeInspection } = options
  return {
    get bytesRead() {
      return tail.bytesRead
    },
    async append(offset, input, { signal, onProgress } = {}) {
      if (offset !== tail.bytesRead) throw new SessionError('OFFSET_MISMATCH')
      const result = await run(
        input,
        { signal, onProgress, sourceId, maxSamples, maxDiagnostics, includeInspection },
        'summary'
      ).next()
      if (!result.done || (result.value && !('tokenUsage' in result.value)))
        throw new SessionError('WASM_RUNTIME')
      return result.value ?? null
    },
    dispose
  }
}

// Overlap independent reads while keeping the sum of pending and completed
// tasks bounded. A slow first file must not block delivery of later summaries.
export async function* summarizeMany(
  inputs: readonly SessionInput[],
  options: ManyOptions = {}
): AsyncGenerator<SessionResult> {
  const width = options.concurrency ?? 2
  if (width !== 1 && width !== 2) throw new SessionError('RESOURCE_LIMIT')
  const stop = new AbortController()
  const signal = combineSignals(stop.signal, options.signal)
  check(signal)
  if (!inputs.length) return
  const { maxSamples, maxDiagnostics } = limits(options)
  const module = await loadModule(options)
  const pending = new Set<Promise<void>>()
  const ready: SessionResult[] = []
  let notify: (() => void) | undefined
  async function run(index: number): Promise<SessionResult> {
    const engine = makeEngine(module)
    try {
      const source = inputs[index]
      const input = typeof source === 'function' ? source(signal) : source
      const summary = await engine.summarize(input, {
        signal,
        maxSamples,
        maxDiagnostics,
        includeInspection: options.includeInspection,
        onProgress: (bytes) => options.onProgress?.(index, bytes)
      })
      return { index, summary }
    } catch (error) {
      return { index, error: error instanceof SessionError ? error : new SessionError('INPUT_READ') }
    } finally {
      engine.dispose()
    }
  }
  let next = 0
  try {
    while (next < inputs.length || pending.size || ready.length) {
      check(signal)
      while (next < inputs.length && pending.size + ready.length < width) {
        check(signal)
        const task = run(next++).then((result) => {
          ready.push(result)
          pending.delete(task)
          notify?.()
        })
        pending.add(task)
      }
      if (!ready.length)
        await new Promise<void>((resolve) => {
          notify = resolve
        })
      notify = undefined
      check(signal)
      yield ready.shift()!
    }
    check(signal)
  } finally {
    if (pending.size) stop.abort()
    await Promise.all(pending)
  }
}

export interface IndexedRecord extends IndexRecord {
  timestamp: string | null
  payloadType: string | null
  role: string | null
  read(): Promise<unknown>
}

/** Index an immutable, already decoded JSONL Blob. Read only selected bodies.
 * Adjacent small reads reuse a bounded byte window, never a decoded document. */
export async function* indexedRecords(
  blob: Blob,
  options: {
    wasm?: WasmSource
    signal?: AbortSignal
    maxRecordBytes?: number
    onProgress?: (bytes: number) => void
  } = {}
): AsyncGenerator<IndexedRecord> {
  const signal = options.signal ?? new AbortController().signal
  check(signal)
  const max = limit(options.maxRecordBytes ?? 64 * 1024 ** 2, Number.MAX_SAFE_INTEGER)
  const parser = bind(await loadModule(options), {}, 'headers')
  const scheduler = createScheduler()
  let start = 0,
    window = new Uint8Array()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  function wrap(row: IndexRecord): IndexedRecord {
    const { byteStart, byteEnd } = row
    return {
      ...(row as Omit<IndexedRecord, 'read'>),
      async read() {
        check(signal)
        if (row.type === null || byteStart < 0 || byteEnd > blob.size || byteEnd < byteStart)
          throw new SessionError('INPUT_READ')
        if (byteEnd - byteStart > max) throw new SessionError('RESOURCE_LIMIT')
        let bytes = window,
          base = start
        if (byteStart < base || byteEnd > base + bytes.length) {
          base = byteStart
          bytes = await readRange(
            blob,
            {
              byteStart,
              byteEnd: Math.min(blob.size, Math.max(byteEnd, base + 1024 ** 2))
            },
            options.signal
          )
          check(signal)
          if (bytes.length <= 1024 ** 2) {
            start = base
            window = bytes
          }
        }
        try {
          return JSON.parse(decoder.decode(bytes.subarray(byteStart - base, byteEnd - base)))
        } catch {
          // Never expose JSON.parse excerpts from a replaced input.
          window = new Uint8Array()
          throw new SessionError('INPUT_READ')
        }
      }
    }
  }
  for await (const rows of pump(
    { input: blob, compression: 'none' },
    signal,
    parser,
    scheduler,
    options.onProgress
  )) {
    for (const row of rows) {
      check(signal)
      yield wrap(row)
    }
  }
  const tail = parser.feed()
  if (Array.isArray(tail))
    for (const row of tail) {
      check(signal)
      yield wrap(row)
    }
  options.onProgress?.(scheduler.bytesRead)
  check(signal)
}

/** Locate visible message text and explicitly confirmed file operations in one pass. */
export async function inspectTrace(
  input: Input,
  options: Pick<Options, 'signal' | 'onProgress'> & {
    wasm?: WasmSource
    query?: string
    maxMatches?: number
  } = {}
): Promise<TraceReport> {
  const signal = options.signal ?? new AbortController().signal
  check(signal)
  const reader = bind(await loadModule(options), {}, 'summary')
  reader.startTrace(options.query ?? '', options.maxMatches ?? 1000)
  const scheduler = createScheduler()
  try {
    for await (const _ of pump(input, signal, reader, scheduler, options.onProgress))
      throw new SessionError('WASM_RUNTIME')
    const result = reader.finishTrace()
    if (!result || !('matchingMessages' in result)) throw new SessionError('WASM_RUNTIME')
    options.onProgress?.(scheduler.bytesRead)
    check(signal)
    return result
  } catch (e) {
    throw inputError(e)
  }
}
