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
  const parts: Blob[] = []
  for await (const chunk of decodeInput(
    { input: file, compression: /\.gz$/i.test(file.name) ? 'gzip' : 'zstd', maxDecodedBytes },
    { signal }
  )) {
    parts.push(new Blob([chunk]))
  }
  return new File(parts, file.name.replace(/\.(gz|zst)$/i, ''), { lastModified: file.lastModified })
}

export function sourceProgress(file: File, expanded: File, n: number) {
  return expanded.size ? Math.floor((n / expanded.size) * file.size) : file.size
}
