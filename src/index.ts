import { bind, limits, loadModule } from './wasm.js'
import { chunks } from './input.js'
import {
  SessionError,
  type Batch,
  type Engine,
  type Input,
  type Options,
  type ManyOptions,
  type SessionInput,
  type SessionResult,
  type SessionTail,
  type Summary,
  type WasmSource
} from './types.js'
export * from './types.js'

const YIELD_INTERVAL_MS = 32

function check(signal: AbortSignal) {
  if (signal.aborted) throw new SessionError('ABORTED')
}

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

  const taskSignal = (options: Options) =>
    options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal

  function dispose() {
    lifetime.abort()
    if (tail) tail.binding = undefined
  }

  // Only an explicit append-only session may retain an instance between calls.
  async function* run(
    input: Input,
    options: Options,
    mode: 'summary' | 'index',
    signal = taskSignal(options)
  ): AsyncGenerator<Batch, Summary | undefined> {
    if (lifetime.signal.aborted) throw new SessionError('DISPOSED')
    if (active) throw new SessionError('ENGINE_BUSY')
    check(signal)
    active = true
    try {
      const task = tail?.binding ?? bind(module, options, tail ? 'tail' : mode)
      if (tail) tail.binding = task
      const { capacity, feed, nextSteps } = task
      const identity = options.sourceId === undefined ? {} : { sourceId: options.sourceId }
      let bytesRead = tail?.bytesRead ?? 0
      let lastYield = performance.now()
      async function yieldControl() {
        await new Promise((resolve) => setTimeout(resolve, 0))
        lastYield = performance.now()
      }
      for await (const chunk of chunks(input, signal)) {
        // Even an empty chunk must reach the cooperative scheduling check.
        let pos = 0
        do {
          check(signal)
          const part = chunk.subarray(pos, pos + capacity)
          const output = part.length ? feed(part) : undefined
          pos += part.length
          bytesRead += part.length
          if (Array.isArray(output)) {
            yield { ...identity, records: output }
            check(signal)
          }
          if (performance.now() - lastYield >= YIELD_INTERVAL_MS) {
            options.onProgress?.(bytesRead)
            await yieldControl()
          }
        } while (pos < chunk.length)
      }
      check(signal)
      const result = feed()
      if (result && !Array.isArray(result)) {
        for (let page = nextSteps(); page; page = nextSteps()) {
          result.tokenUsage.steps.push(...page)
          if (performance.now() - lastYield >= YIELD_INTERVAL_MS) {
            await yieldControl()
            check(signal)
          }
        }
      }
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
      if (error instanceof SessionError) throw error
      throw new SessionError(error instanceof WebAssembly.RuntimeError ? 'WASM_RUNTIME' : 'INPUT_READ')
    } finally {
      active = false
    }
  }

  return { run, taskSignal, dispose }
}

function makeEngine(module: WebAssembly.Module): Engine {
  const { run, taskSignal, dispose } = createRunner(module)
  return {
    async summarize(input, options = {}) {
      const result = await run(input, options, 'summary').next()
      if (!result.done || !result.value) throw new SessionError('WASM_RUNTIME')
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
  options: Pick<Options, 'sourceId' | 'maxSamples' | 'maxDiagnostics'> & { wasm?: WasmSource } = {}
): Promise<SessionTail> {
  const module = await loadModule(options, true)
  const tail: TailState = { bytesRead: 0 }
  const { run, dispose } = createRunner(module, tail)
  const { sourceId, maxSamples, maxDiagnostics } = options
  return {
    get bytesRead() {
      return tail.bytesRead
    },
    async append(offset, input, { signal, onProgress } = {}) {
      if (offset !== tail.bytesRead) throw new SessionError('OFFSET_MISMATCH')
      const result = await run(
        input,
        { signal, onProgress, sourceId, maxSamples, maxDiagnostics },
        'summary'
      ).next()
      if (!result.done) throw new SessionError('WASM_RUNTIME')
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
  const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal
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
