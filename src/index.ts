import { chunks } from './input.js'
import {
  SessionError,
  type Batch,
  type Engine,
  type ErrorCode,
  type IndexRecord,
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

interface Binding {
  memory: WebAssembly.Memory
  capacity(): number
  begin(index: number, samples: number, diagnostics: number): number
  begin_v2?(index: number, samples: number, diagnostics: number): number
  next_steps?(): number
  snapshot?(): number
  feed(len: number, last: number): number
  output(): number
}

// Paired with encode_index in session-wasm. The view is borrowed only until
// the next feed. All returned fields are detached JS values.
const recordKinds = [
  'session_meta',
  'turn_context',
  'event_msg',
  'response_item',
  'token_usage_record',
  'compacted',
  'world_state',
  'rollback'
]
const diagnostics = ['JSONL_LINE_INVALID', 'JSON_DEPTH_LIMIT', 'JSON_FIELD_LIMIT'] as const

function decodeIndex(data: DataView, decoder: TextDecoder, sequence: number) {
  const rows: IndexRecord[] = []
  for (let pos = 0; pos < data.byteLength;) {
    if (pos + 28 > data.byteLength) throw new SessionError('WASM_RUNTIME')
    const line = data.getFloat64(pos, true)
    const byteStart = data.getFloat64(pos + 8, true)
    const byteEnd = data.getFloat64(pos + 16, true)
    const lineEnd = byteEnd + data.getUint16(pos + 24, true)
    const tag = data.getUint16(pos + 26, true)
    pos += 28
    // One entry per nonempty line, including every damaged line.
    sequence++
    if (tag >= 0xff00) {
      if (tag - 0xff00 >= diagnostics.length) throw new SessionError('WASM_RUNTIME')
      rows.push({
        line,
        sequence,
        byteStart,
        byteEnd,
        lineEnd,
        type: null,
        diagnostic: diagnostics[tag - 0xff00]
      })
    } else {
      let type = recordKinds[tag - 0x8000]
      if (tag < 0x8000) {
        if (pos + tag > data.byteLength) throw new SessionError('WASM_RUNTIME')
        type = decoder.decode(new Uint8Array(data.buffer, data.byteOffset + pos, tag))
        pos += tag
      } else if (type === undefined) throw new SessionError('WASM_RUNTIME')
      rows.push({ line, sequence, byteStart, byteEnd, lineEnd, type })
    }
  }
  return rows
}

async function compile(source: WasmSource): Promise<WebAssembly.Module> {
  if (source instanceof WebAssembly.Module) return source
  if (!(source instanceof URL)) return WebAssembly.compile(source)
  if (source.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node) {
    const nodeFS = 'node:fs/promises'
    const fs: typeof import('node:fs/promises') = await import(nodeFS)
    return WebAssembly.compile(await fs.readFile(source))
  }
  const response = await fetch(source)
  if (!response.ok) throw new SessionError('WASM_INIT')
  return WebAssembly.compile(await response.arrayBuffer())
}

function limit(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new SessionError('RESOURCE_LIMIT')
  return value
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new SessionError('ABORTED')
}

let defaultModule: Promise<WebAssembly.Module> | undefined

async function loadModule(options: { wasm?: WasmSource }) {
  let module: WebAssembly.Module
  try {
    module = options.wasm
      ? await compile(options.wasm)
      : await (defaultModule ??= compile(new URL('./session.wasm', import.meta.url)).catch((error) => {
          defaultModule = undefined
          throw error
        }))
    const kinds = new Map(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))
    if (
      WebAssembly.Module.imports(module).length ||
      kinds.get('memory') !== 'memory' ||
      (kinds.has('begin_v2') &&
        (kinds.get('begin_v2') !== 'function' || kinds.get('next_steps') !== 'function')) ||
      !['begin', 'capacity', 'feed', 'output'].every((name) => kinds.get(name) === 'function')
    )
      throw new SessionError('WASM_INIT')
  } catch {
    throw new SessionError('WASM_INIT')
  }

  return module
}

export async function createEngine(options: { wasm?: WasmSource } = {}): Promise<Engine> {
  return makeEngine(await loadModule(options))
}

interface TailState {
  bytesRead: number
  binding?: { wasm: Binding; ptr: number }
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
    index: boolean,
    signal = taskSignal(options)
  ): AsyncGenerator<Batch, Summary | undefined> {
    if (lifetime.signal.aborted) throw new SessionError('DISPOSED')
    if (active) throw new SessionError('ENGINE_BUSY')
    check(signal)
    active = true
    try {
      const wasm = tail?.binding?.wasm ?? (new WebAssembly.Instance(module).exports as unknown as Binding)
      const capacity = wasm.capacity()
      if (capacity <= 0) throw new SessionError('WASM_INIT')
      const ptr =
        tail?.binding?.ptr ??
        (wasm.begin_v2 ?? wasm.begin)(
          Number(index),
          limit(options.maxSamples ?? 100_000, 100_000),
          limit(options.maxDiagnostics ?? 32, 1024)
        )
      if (tail) tail.binding = { wasm, ptr }
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      let sequence = 0
      const identity = options.sourceId === undefined ? {} : { sourceId: options.sourceId }
      function outputText(length: number) {
        // Allocations may have grown memory and detached the previous view.
        return decoder.decode(new Uint8Array(wasm.memory.buffer, wasm.output(), length))
      }
      function feed(data?: Uint8Array) {
        if (data) new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
        const length = !data && tail ? wasm.snapshot!() : wasm.feed(data?.length ?? 0, Number(!data))
        if (!length) return
        if (length > 0 && index && wasm.begin_v2) {
          const rows = decodeIndex(new DataView(wasm.memory.buffer, wasm.output(), length), decoder, sequence)
          sequence += rows.length
          return rows
        }
        const text = outputText(Math.abs(length))
        if (length < 0) throw new SessionError(text as ErrorCode)
        return JSON.parse(text) as Summary | IndexRecord[]
      }
      let bytesRead = tail?.bytesRead ?? 0
      let lastYield = performance.now()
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
          if (performance.now() - lastYield >= 32) {
            options.onProgress?.(bytesRead)
            await new Promise((resolve) => setTimeout(resolve, 0))
            lastYield = performance.now()
          }
        } while (pos < chunk.length)
      }
      check(signal)
      const result = feed()
      if (result && !Array.isArray(result) && wasm.begin_v2) {
        for (;;) {
          const size = wasm.next_steps!()
          if (!size) break
          result.tokenUsage.steps.push(...JSON.parse(outputText(size)))
          if (performance.now() - lastYield >= 32) {
            await new Promise((resolve) => setTimeout(resolve, 0))
            check(signal)
            lastYield = performance.now()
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
      const result = await run(input, options, false).next()
      if (!result.done || !result.value) throw new SessionError('WASM_RUNTIME')
      return result.value
    },
    async *scan(input, options = {}) {
      const signal = taskSignal(options)
      const task = run(input, options, true, signal)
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
  const module = await loadModule(options)
  if (!WebAssembly.Module.exports(module).some((e) => e.name === 'snapshot' && e.kind === 'function'))
    throw new SessionError('WASM_INIT')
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
        false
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
  const maxSamples = limit(options.maxSamples ?? 100_000, 100_000)
  const maxDiagnostics = limit(options.maxDiagnostics ?? 32, 1024)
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
