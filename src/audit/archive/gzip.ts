import { SessionError } from '../../types.js'
import { limit } from '../../wasm.js'
import { decodeInput } from '../../input.js'
// Adapted from the MIT reference. See vendor/README.md.
export async function gzip(source: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (typeof CompressionStream === 'undefined') throw new Error('此浏览器不支持 Gzip，请使用 JSONL 格式')
  return new Response(source.stream().pipeThrough(new CompressionStream('gzip'), { signal })).blob()
}

export async function openSessionFile(file: File, signal?: AbortSignal, maxDecodedBytes = 8 * 1024 ** 3) {
  signal?.throwIfAborted()
  limit(maxDecodedBytes, Number.MAX_SAFE_INTEGER)
  if (!/\.jsonl\.(gz|zst)$/i.test(file.name)) {
    if (file.size > maxDecodedBytes) throw new SessionError('RESOURCE_LIMIT')
    return file
  }
  const chunks = decodeInput(
    { input: file, compression: /\.gz$/i.test(file.name) ? 'gzip' : 'zstd', maxDecodedBytes },
    { signal }
  )
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const next = await chunks.next()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel() {
      await chunks.return(undefined)
    }
  })
  const blob = await new Response(stream).blob()
  return new File([blob], file.name.replace(/\.(gz|zst)$/i, ''), {
    lastModified: file.lastModified,
    type: 'application/x-ndjson'
  })
}

export function sourceProgress(file: File, expanded: File, n: number) {
  return expanded.size ? Math.floor((n / expanded.size) * file.size) : file.size
}
