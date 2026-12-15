import { SessionError, type Input } from './types.js'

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

export async function* chunks(input: Input, signal: AbortSignal): AsyncGenerator<Uint8Array> {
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
