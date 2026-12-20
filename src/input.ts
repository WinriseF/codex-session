import { limit, type bind } from './wasm.js'
import { decode, describe, zstdPages } from './compression.js'
import { SessionError, type Input, type RawInput } from './types.js'

// Stop waiting even when a producer stalls. A shared operation may outlive this caller.
export function waitFor<T>(read: Promise<T> | (() => Promise<T>), signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    // Always observe a shared promise, even when this caller already left.
    // A lazy read can still be skipped before it touches the provider.
    const pending =
      typeof read === 'function'
        ? Promise.resolve().then(() => {
            signal.throwIfAborted()
            return read()
          })
        : read
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// Borrow a page only when the consumer finishes with it before the next read.
function byteReader(source: ReadableStream<Uint8Array>) {
  try {
    return source.getReader({ mode: 'byob' })
  } catch {
    // Some Blob providers expose ordinary streams without a byte controller.
    return undefined
  }
}

// Never surface raw reader errors, which may contain a path or private bytes.
// Preserve SDK failure codes across compression and the public streaming APIs.
export function inputError(error: unknown) {
  if (error instanceof SessionError) return error
  return new SessionError(error instanceof WebAssembly.RuntimeError ? 'WASM_RUNTIME' : 'INPUT_READ')
}

type ByteRange = { byteStart: number; byteEnd: number }

// Blob.slice silently clamps invalid bounds. A source reference must
// retrieve exactly the bytes recorded during indexing, including on disk.
export function sliceOf(blob: Blob, range: ByteRange) {
  try {
    const { byteStart, byteEnd } = range
    if (
      !Number.isSafeInteger(byteStart) ||
      !Number.isSafeInteger(byteEnd) ||
      byteStart < 0 ||
      byteEnd < byteStart ||
      byteEnd > blob.size
    )
      throw new SessionError('INPUT_READ')
    const slice = blob.slice(byteStart, byteEnd)
    if (slice.size !== byteEnd - byteStart) throw new SessionError('INPUT_READ')
    return slice
  } catch (error) {
    throw inputError(error)
  }
}

export async function readRange(blob: Blob, range: ByteRange, signal?: AbortSignal) {
  check(signal)
  try {
    return await readBytes(sliceOf(blob, range), signal)
  } catch (error) {
    // The SDK range APIs use SessionError, while the editor uses the
    // caller's AbortSignal reason for reads of individual Blob parts.
    check(signal)
    throw error
  }
}

export async function readBytes(part: Blob, signal?: AbortSignal) {
  try {
    // Blob.arrayBuffer has no cancellation hook. Stop waiting for late bytes.
    const buffer = await (signal ? waitFor(() => part.arrayBuffer(), signal) : part.arrayBuffer())
    signal?.throwIfAborted()
    const bytes = new Uint8Array(buffer)
    if (bytes.byteLength !== part.size) throw new SessionError('INPUT_READ')
    return bytes
  } catch (error) {
    signal?.throwIfAborted()
    throw inputError(error)
  }
}

/** @internal Only borrow a page until the next read. */
export async function* readChunks(
  input: RawInput | Iterable<Uint8Array>,
  signal?: AbortSignal,
  mode?: 'reuse' | 'owned'
): AsyncGenerator<Uint8Array> {
  let byob: import('node:stream/web').ReadableStreamBYOBReader | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array> | undefined
  let complete = false
  try {
    if (input instanceof Uint8Array) {
      yield input
      return
    }
    // An apparently valid JSONL prefix can still be a truncated Blob.
    let remaining = input instanceof Blob ? input.size : undefined
    const source = input instanceof Blob ? input.stream() : input
    if ('getReader' in source) {
      if (mode && remaining !== undefined && remaining >= 1024 ** 2) byob = byteReader(source)
      if (!byob) reader = source.getReader()
    } else {
      iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]()
    }
    let buffer = byob && mode === 'reuse' ? new Uint8Array(1024 ** 2) : undefined
    function read(): Promise<IteratorYieldResult<Uint8Array> | { done: true }> {
      if (!byob) return reader ? reader.read() : Promise.resolve(iterator!.next())
      if (buffer) return byob.read(buffer)
      // Node Blob streams normally return 64 KiB at a time. Each pending
      // decoder write owns its page. Request a short final page, then one
      // more byte to verify EOF rather than trusting the declared size.
      const min = Math.min(remaining || 1, 1024 ** 2)
      return byob.read(new Uint8Array(min), { min })
    }
    while (true) {
      const part = await (signal ? waitFor(read, signal) : read())
      if (part.done) {
        complete = true
        if (remaining !== undefined && remaining !== 0) throw new SessionError('INPUT_READ')
        return
      }
      if (!(part.value instanceof Uint8Array)) throw new SessionError('INPUT_READ')
      if (remaining !== undefined) {
        remaining -= part.value.byteLength
        if (remaining < 0) throw new SessionError('INPUT_READ')
      }
      yield part.value
      if (buffer) buffer = new Uint8Array(part.value.buffer as ArrayBuffer)
    }
  } catch (error) {
    check(signal)
    throw inputError(error)
  } finally {
    if (!complete) {
      void (reader ?? byob)?.cancel().catch(() => {})
      // A stalled or rejected return must not mask cancellation or read failure.
      if (iterator)
        void Promise.resolve()
          .then(() => iterator?.return?.())
          .catch(() => {})
    }
    if (byob) byob.releaseLock()
    else reader?.releaseLock()
  }
}

const YIELD_INTERVAL_MS = 32

export function combineSignals(lifetime: AbortSignal, external?: AbortSignal) {
  return external ? AbortSignal.any([lifetime, external]) : lifetime
}

export function check(signal?: AbortSignal) {
  if (signal?.aborted) throw new SessionError('ABORTED')
}

export function createScheduler(bytesRead = 0) {
  let lastYield = performance.now()
  return {
    bytesRead,
    sourceBytes: 0,
    due: () => performance.now() - lastYield >= YIELD_INTERVAL_MS,
    async pause() {
      await new Promise<void>((resolve) => {
        if (typeof setImmediate === 'function') setImmediate(resolve)
        else setTimeout(resolve, 0)
      })
      lastYield = performance.now()
    }
  }
}

export async function* pump(
  input: Input,
  signal: AbortSignal,
  { capacity, feed }: Pick<ReturnType<typeof bind>, 'capacity' | 'feed'>,
  scheduler: ReturnType<typeof createScheduler>,
  onProgress?: (n: number) => void
) {
  const source = describe(input)
  const max = limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  const initial = scheduler.bytesRead
  const compressed = source.compression !== 'none'
  const stop = compressed ? new AbortController() : undefined
  const upstream = combineSignals(signal, stop?.signal)
  scheduler.sourceBytes = 0

  async function reportProgress() {
    onProgress?.(scheduler.bytesRead)
    await scheduler.pause()
    check(signal)
  }

  // Compressed input can consume many chunks before producing any output.
  // Keep both sides of the decoder responsive to progress and cancellation.
  async function* counted() {
    try {
      for await (const chunk of readChunks(source.input, upstream, zstdPages(source))) {
        scheduler.sourceBytes += chunk.length
        check(signal)
        yield chunk
        if (scheduler.due()) await reportProgress()
      }
    } catch (e) {
      if (e instanceof SessionError) throw e
      throw new SessionError('INPUT_READ')
    }
  }
  const stream = compressed ? decode(counted(), source, signal) : readChunks(source.input, signal, 'reuse')
  try {
    for await (const chunk of stream) {
      if (scheduler.bytesRead - initial + chunk.length > max) throw new SessionError('RESOURCE_LIMIT')
      // Even an empty chunk must reach the cooperative scheduling check.
      let pos = 0
      do {
        check(signal)
        const part = chunk.subarray(pos, pos + capacity)
        const output = part.length ? feed(part) : undefined
        pos += part.length
        scheduler.bytesRead += part.length
        if (Array.isArray(output)) {
          yield output
          check(signal)
        }
        if (scheduler.due()) await reportProgress()
      } while (pos < chunk.length)
    }
  } finally {
    stop?.abort()
  }
  check(signal)
  if (!compressed) scheduler.sourceBytes = scheduler.bytesRead - initial
}

/** Decode for consumers that need a seekable source, e.g. a detail inspector.
 * Copies borrowed WASM views before handing them to the caller. */
export async function* decodeInput(
  input: Input,
  options: { signal?: AbortSignal } = {}
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const stop = new AbortController()
  const signal = combineSignals(stop.signal, options.signal)
  const source = describe(input)
  const max = limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  const raw = readChunks(source.input, signal, zstdPages(source))
  const stream = source.compression === 'none' ? raw : decode(raw, source, signal)
  let bytes = 0
  try {
    check(signal)
    for await (const part of stream) {
      check(signal)
      bytes += part.length
      if (bytes > max) throw new SessionError('RESOURCE_LIMIT')
      yield new Uint8Array(part)
    }
    check(signal)
  } finally {
    stop.abort()
  }
}
