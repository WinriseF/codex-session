import { SessionError, type Input, type IndexRecord, type Summary } from './types.js'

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

async function* chunks(input: Input, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  if (input instanceof Uint8Array) {
    yield input
    return
  }
  const source = input instanceof Blob ? input.stream() : input
  const reader = 'getReader' in source ? source.getReader() : undefined
  const iterator = !reader && Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : undefined
  if (!reader && !iterator) throw new SessionError('INPUT_READ')
  let complete = false
  try {
    while (true) {
      const part = await next<IteratorResult<Uint8Array>>(
        () => (reader ? reader.read() : iterator!.next()),
        signal
      )
      if (part.done) {
        complete = true
        return
      }
      if (!(part.value instanceof Uint8Array)) throw new SessionError('INPUT_READ')
      yield part.value
    }
  } finally {
    if (!complete) {
      void reader?.cancel().catch(() => {})
      if (iterator)
        void Promise.resolve()
          .then(() => iterator.return?.())
          .catch(() => {})
    }
    reader?.releaseLock()
  }
}

const YIELD_INTERVAL_MS = 32

export function check(signal: AbortSignal) {
  if (signal.aborted) throw new SessionError('ABORTED')
}

export function createScheduler(bytesRead = 0) {
  let lastYield = performance.now()
  return {
    bytesRead,
    due: () => performance.now() - lastYield >= YIELD_INTERVAL_MS,
    async pause() {
      await new Promise((resolve) => setTimeout(resolve, 0))
      lastYield = performance.now()
    }
  }
}

export async function* pump(
  input: Input,
  signal: AbortSignal,
  { capacity, feed }: { capacity: number; feed(data: Uint8Array): Summary | IndexRecord[] | undefined },
  scheduler: ReturnType<typeof createScheduler>,
  onProgress?: (n: number) => void
) {
  for await (const chunk of chunks(input, signal)) {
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
      if (scheduler.due()) {
        onProgress?.(scheduler.bytesRead)
        await scheduler.pause()
      }
    } while (pos < chunk.length)
  }
  check(signal)
}
