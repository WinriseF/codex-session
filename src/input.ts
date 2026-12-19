import { limit, type bind } from './wasm.js'
import { decode, describe } from './compression.js'
import { SessionError, type Input, type RawInput } from './types.js'

// Cancel pending reads even when upstream stops producing chunks. A rejected
// iterator.return() on an abandoned producer must not hide the original error.
function next<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new SessionError('ABORTED'))
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    Promise.resolve()
      .then(read)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop))
  })
}

// Only the synchronous feed path can return a borrowed buffer for the next
// read. Decoders and public iterators may hold on to earlier chunks.
function byteReader(source: ReadableStream<Uint8Array>) {
  try {
    return source.getReader({ mode: 'byob' })
  } catch {
    // Some Blob providers expose ordinary streams without a byte controller.
    return undefined
  }
}

async function* chunks(input: RawInput, signal: AbortSignal, reuse = false): AsyncGenerator<Uint8Array> {
  if (input instanceof Uint8Array) {
    yield input
    return
  }
  // Check the physical bytes at their source, before any decompression.
  // A truncated stream can still end on a perfectly valid JSONL boundary.
  let remaining = input instanceof Blob ? input.size : undefined
  const source = input instanceof Blob ? input.stream() : input
  const byob =
    reuse && remaining !== undefined && remaining >= 1024 ** 2 && 'getReader' in source
      ? byteReader(source)
      : undefined
  const reader = !byob && 'getReader' in source ? source.getReader() : undefined
  const iterator =
    !byob && !reader && Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : undefined
  if (!byob && !reader && !iterator) throw new SessionError('INPUT_READ')
  let buffer = byob ? new Uint8Array(1024 ** 2) : undefined
  let complete = false
  try {
    while (true) {
      const part = await next<IteratorResult<Uint8Array>>(
        () => (byob ? byob.read(buffer!) : reader ? reader.read() : iterator!.next()),
        signal
      )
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
      if (byob) buffer = new Uint8Array(part.value.buffer as ArrayBuffer)
    }
  } finally {
    if (!complete) {
      void (reader ?? byob)?.cancel().catch(() => {})
      if (iterator)
        void Promise.resolve()
          .then(() => iterator.return?.())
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

export function check(signal: AbortSignal) {
  if (signal.aborted) throw new SessionError('ABORTED')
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
      for await (const chunk of chunks(source.input, upstream)) {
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
  const stream = compressed ? decode(counted(), source, signal) : chunks(source.input, signal, true)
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
  for await (const bytes of decodedViews(input, options)) yield new Uint8Array(bytes)
}

// Borrow only until the next iteration. Consumers must copy data before
// retaining it, especially pages backed by a reusable Zstd decoder.
export async function* decodedViews(
  input: Input,
  options: { signal?: AbortSignal; onSourceBytes?: (n: number) => void }
) {
  const stop = new AbortController()
  const signal = combineSignals(stop.signal, options.signal)
  const source = describe(input)
  const max = limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  async function* counted() {
    let bytes = 0
    for await (const part of chunks(source.input, signal)) {
      bytes += part.length
      options.onSourceBytes?.(bytes)
      yield part
    }
  }
  const raw = options.onSourceBytes ? counted() : chunks(source.input, signal)
  const stream = source.compression === 'none' ? raw : decode(raw, source, signal)
  let bytes = 0
  try {
    check(signal)
    for await (const part of stream) {
      check(signal)
      bytes += part.length
      if (bytes > max) throw new SessionError('RESOURCE_LIMIT')
      yield part
    }
    check(signal)
  } finally {
    stop.abort()
  }
}
