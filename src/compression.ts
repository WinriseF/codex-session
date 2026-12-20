// Decoded chunks are borrowed until the consumer asks for the next one.
// Only the parser sees these views. Public results never alias decoder memory.
import { SessionError, type WasmSource, type Input, type EncodedInput } from './types.js'
import { moduleLoader } from './wasm.js'

export function describe(input: Input): EncodedInput {
  if ('compression' in input) return input
  const name = input instanceof Blob && 'name' in input ? String(input.name) : ''
  if (/\.jsonl\.zst$/i.test(name)) return { input, compression: 'zstd' }
  if (/\.jsonl\.gz$/i.test(name)) return { input, compression: 'gzip' }
  return { input, compression: 'none' }
}

interface Decoder {
  memory: WebAssembly.Memory
  input(): number
  space(): number
  output(): number
  decode(size: number, eof: number): number
}

const zstdModule = moduleLoader(() => new URL('./zstd.wasm', import.meta.url))
// Output page size is part of the ABI in session-compression/src/decoder.rs.
const OUTPUT_PAGE = 128 * 1024
const INPUT_BATCH = 64 * 1024

async function openDecoder(source?: WasmSource) {
  try {
    const compiled = await zstdModule(source)
    const api = new WebAssembly.Instance(compiled).exports as unknown as Decoder
    if (
      !(api.memory instanceof WebAssembly.Memory) ||
      ![api.decode, api.space, api.input, api.output].every((f) => typeof f === 'function')
    )
      throw new Error()
    return api
  } catch {
    throw new SessionError('WASM_INIT')
  }
}

// WASM copies compressed fragments before requesting the next page.
// Node can still be writing the previous page while reading the next one.
/** @internal */
export function zstdPages(source: EncodedInput) {
  if (source.compression !== 'zstd' || !(source.input instanceof Blob) || source.input.size < 1024 ** 2)
    return
  return source.zstdWasm === undefined && typeof process !== 'undefined' && process.versions?.node
    ? 'owned'
    : 'reuse'
}

// Dynamic imports keep Node built-ins out of browser bundles.
async function* nodeZstd(chunks: AsyncIterable<Uint8Array>, signal: AbortSignal, file: boolean) {
  const zlib = 'node:zlib'
  const streams = 'node:stream'
  const { createZstdDecompress, constants }: typeof import('node:zlib') = await import(zlib)
  if (typeof createZstdDecompress !== 'function') return yield* wasmZstd(chunks)

  const { Readable, pipeline }: typeof import('node:stream') = await import(streams)
  // Two 1 MiB input pages let the disk reader fill the next page while
  // Zstd is working. Never increase the queue for arbitrary input streams.
  const settings = {
    // Preserve the decoder's Buffer boundaries. A byte-mode async
    // iterator otherwise concatenates queued pages into a fresh allocation.
    readableObjectMode: true,
    readableHighWaterMark: 2,
    writableHighWaterMark: file ? 2 * 1024 ** 2 : undefined,
    chunkSize: 2 * 1024 * 1024,
    params: { [constants.ZSTD_d_windowLogMax]: 23 } // Same 8 MiB window as WASM.
  }
  const decoder = createZstdDecompress(settings)
  const src = Readable.from(chunks, { objectMode: false, signal })
  // Pipeline forwards source failures to the decoder's async iterator.
  pipeline(src, decoder, () => {})
  try {
    for await (const part of decoder) yield part as Uint8Array
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ZSTD_error_frameParameter_windowTooLarge')
      throw new SessionError('RESOURCE_LIMIT')
    throw error
  } finally {
    decoder.destroy()
    src.destroy()
  }
}

async function* wasmZstd(chunks: AsyncIterable<Uint8Array>, source?: WasmSource) {
  const api = await openDecoder(source)
  function* drain(size: number, final: boolean) {
    while (true) {
      const n = api.decode(size, Number(final))
      if (n < 0) throw new SessionError(n === -2 ? 'RESOURCE_LIMIT' : 'DECOMPRESSION_FAILED')
      if (!n) return
      yield new Uint8Array(api.memory.buffer, api.output(), n)
      if (n < OUTPUT_PAGE) return
      size = 0
    }
  }
  // Coalesce tiny fragments. A complete 128 KiB block plus framing fits
  // into the 256 KiB input area even when its header spans two reads.
  let buffered = 0
  for await (const data of chunks) {
    let pos = 0
    while (pos < data.length) {
      const space = api.space() - buffered
      if (space <= 0) throw new SessionError('DECOMPRESSION_FAILED')
      const part = data.subarray(pos, pos + space)
      new Uint8Array(api.memory.buffer, api.input() + buffered, part.length).set(part)
      buffered += part.length
      pos += part.length
      if (buffered >= INPUT_BATCH || part.length === space) {
        yield* drain(buffered, false)
        buffered = 0
      }
    }
    if (!data.length) yield data
  }
  yield* drain(buffered, true)
}

async function* gzip(chunks: AsyncGenerator<Uint8Array>, signal: AbortSignal) {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const part = await chunks.next()
      if (part.done) controller.close()
      else controller.enqueue(part.value as Uint8Array<ArrayBuffer>)
    },
    cancel() {
      void chunks.return(undefined).catch(() => {})
    }
  })
  const reader = source.pipeThrough(new DecompressionStream('gzip'), { signal }).getReader()
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) return
      yield part.value
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function* decode(
  chunks: AsyncGenerator<Uint8Array>,
  options: EncodedInput,
  signal: AbortSignal
) {
  if (options.compression !== 'gzip' && options.compression !== 'zstd')
    throw new SessionError('DECOMPRESSION_FAILED')
  try {
    if (options.compression === 'gzip') yield* gzip(chunks, signal)
    else if (options.zstdWasm === undefined && typeof process !== 'undefined' && process.versions?.node)
      yield* nodeZstd(chunks, signal, zstdPages(options) === 'owned')
    else yield* wasmZstd(chunks, options.zstdWasm)
  } catch (e) {
    if (signal.aborted) throw new SessionError('ABORTED')
    if (e instanceof SessionError) throw e
    throw new SessionError('DECOMPRESSION_FAILED')
  } finally {
    void chunks.return(undefined).catch(() => {})
  }
}
