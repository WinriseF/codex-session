// Decoded chunks are borrowed until the consumer asks for the next one.
// Only the parser sees these views. Public results never alias decoder memory.
import { SessionError, type WasmSource, type Input, type EncodedInput } from './types.js'
import { compile } from './wasm.js'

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

let cached: Promise<WebAssembly.Module> | undefined
async function open(source?: WasmSource) {
  try {
    const compiled = source
      ? await compile(source)
      : await (cached ??= compile(new URL('./zstd.wasm', import.meta.url)).catch((e) => {
          cached = undefined
          throw e
        }))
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

async function* zstd(chunks: AsyncIterable<Uint8Array>, signal: AbortSignal, source?: WasmSource) {
  // Node runs native decompression on its worker pool. Avoid making browser
  // bundlers resolve built-ins, and honor an explicitly selected WASM binary.
  if (source === undefined && typeof process !== 'undefined' && process.versions?.node) {
    const zlib = 'node:zlib',
      streams = 'node:stream'
    const { createZstdDecompress, constants }: typeof import('node:zlib') = await import(zlib)
    if (typeof createZstdDecompress === 'function') {
      const { Readable, pipeline }: typeof import('node:stream') = await import(streams)
      const decoder = createZstdDecompress({
        chunkSize: 1024 * 1024,
        params: { [constants.ZSTD_d_windowLogMax]: 23 }
      })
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
      return
    }
  }
  const api = await open(source)
  function* drain(size: number, final: boolean) {
    while (true) {
      const n = api.decode(size, Number(final))
      if (n < 0) throw new SessionError(n === -2 ? 'RESOURCE_LIMIT' : 'DECOMPRESSION_FAILED')
      if (!n) return
      yield new Uint8Array(api.memory.buffer, api.output(), n)
      if (n < 131072) return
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
      if (buffered >= 65536 || part.length === space) {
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
    const stream =
      options.compression === 'gzip' ? gzip(chunks, signal) : zstd(chunks, signal, options.zstdWasm)
    for await (const chunk of stream) {
      yield chunk
    }
  } catch (e) {
    if (signal.aborted) throw new SessionError('ABORTED')
    if (e instanceof SessionError) throw e
    throw new SessionError('DECOMPRESSION_FAILED')
  } finally {
    void chunks.return(undefined).catch(() => {})
  }
}
