import type { SourceRef, TraceEvent } from './types.js'
import { decodeInput, SessionError } from '../index.js'
import { describe } from '../compression.js'
import { analyzeDetail } from './index.js'
import { searchTrace, inspectTrace, createTraceIndex, type TraceIndex } from './trajectory-reader.js'

// Bound the number of simultaneous Blob slices, including for multi-GiB logs.
export async function* commandInput(file: File, refs: SourceRef[]) {
  const chunkSize = 1024 * 1024
  for (let i = 0; i < refs.length; i += 64) {
    const batch = new Blob(
      refs.slice(i, i + 64).flatMap((ref) => [file.slice(ref.byteStart, ref.byteEnd), '\n'])
    )
    for (let start = 0; start < batch.size; start += chunkSize) {
      yield new Uint8Array(await batch.slice(start, start + chunkSize).arrayBuffer())
    }
  }
}

// Extract only the referenced rows from
// the original compressed stream. Preserve physical line numbers for inspection.
export async function extractEvent(chunks: AsyncIterable<Uint8Array<ArrayBuffer>>, event: TraceEvent) {
  const refs = event.refs.map((r) => ({ ...r }))
  const ranges = refs
    .map((ref) => ({ ref, start: ref.byteStart, end: ref.byteEnd }))
    .sort((a, b) => a.start - b.start)
  const parts: BlobPart[] = []
  let offset = 0,
    size = 0,
    i = 0
  for (const { start, end } of ranges) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start)
      throw new SessionError('INPUT_READ')
    size += end - start
    if (size > 512 * 1024 ** 2) throw new SessionError('RESOURCE_LIMIT')
  }
  let written = 0
  for await (const chunk of chunks) {
    while (i < ranges.length) {
      const { start, end, ref } = ranges[i]
      if (start >= offset + chunk.length) break
      if (start >= offset) ref.byteStart = written
      const bytes = chunk.slice(Math.max(0, start - offset), end - offset)
      parts.push(bytes)
      written += bytes.length
      if (end > offset + chunk.length) break
      ref.byteEnd = written
      i++
    }
    if (i === ranges.length) break
    offset += chunk.length
  }
  if (written !== size) throw new SessionError('INPUT_READ')
  return { file: new File(parts, 'inspection.jsonl'), event: { ...event, refs } }
}

// Preserve the SDK's display-field search semantics without a whole decoded
// log. Split only after LF, and translate batch-relative physical lines back.
export async function searchCompressed(
  chunks: AsyncIterable<Uint8Array<ArrayBuffer>>,
  query: string,
  signal: AbortSignal = new AbortController().signal,
  batchBytes = 4 * 1024 ** 2
) {
  const matches: number[] = []
  let parts: BlobPart[] = [],
    bytes = 0,
    offset = 0,
    lines = 0
  async function flush() {
    const file = new File(parts, 'search.jsonl')
    for (const n of await searchTrace(file, query, signal)) matches.push(offset + n)
    offset += lines
    parts = []
    bytes = lines = 0
  }
  for await (const chunk of chunks) {
    signal.throwIfAborted()
    let start = 0
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, i + 1)) {
      lines++
      if (bytes + i + 1 - start >= batchBytes) {
        parts.push(chunk.subarray(start, i + 1))
        await flush()
        start = i + 1
      }
    }
    if (start < chunk.length) {
      parts.push(chunk.subarray(start))
      bytes += chunk.length - start
      if (bytes > 512 * 1024 ** 2) throw new SessionError('RESOURCE_LIMIT')
    }
  }
  if (bytes) await flush()
  return matches
}

export async function inspectEvent(file: File, event: TraceEvent, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (describe(file).compression === 'none') return inspectTrace(file, event)
  const extracted = await extractEvent(decodeInput(file, { signal }), event)
  return inspectTrace(extracted.file, extracted.event)
}

export async function exportCommands(file: File, refs: SourceRef[], signal?: AbortSignal) {
  const input = describe(file).compression === 'none' ? commandInput(file, refs) : file
  const { result } = await analyzeDetail(input, {
    signal,
    shell: false,
    maxRecordBytes: 512 * 1024 ** 2,
    maxDecodedBytes: 8 * 1024 ** 3
  })
  return result.processes
    .sort((a, b) => a.sequence - b.sequence)
    .map((p) => p.command)
    .filter((cmd) => cmd.trim())
}

// One immutable source per reader. Compressed files stay streaming. If indexing
// exceeds the configured limit, retry as a scan rather than dropping records.
export function createTraceReader(file: File, options: { maxBytes?: number } = {}) {
  let index: Promise<TraceIndex | undefined> | undefined
  const life = new AbortController()
  return {
    async search(query: string, cancel?: AbortSignal) {
      const signal = cancel ? AbortSignal.any([life.signal, cancel]) : life.signal
      signal.throwIfAborted()
      if (describe(file).compression !== 'none')
        return searchCompressed(decodeInput(file, { signal }), query, signal)
      index ??= createTraceIndex(file, { ...options, signal: life.signal }).catch((error) => {
        if (error.code !== 'RESOURCE_LIMIT') {
          index = undefined
          throw error
        }
        return undefined
      })
      const resident = await index
      signal.throwIfAborted()
      if (!resident) return searchTrace(file, query, signal)
      const lines: number[] = []
      for (;;) {
        const page = resident.search(query, { offset: lines.length, limit: 10000 })
        lines.push(...page.lines)
        if (!page.lines.length || lines.length >= page.total) return lines
      }
    },
    dispose() {
      life.abort()
      void index?.then(
        (idx) => idx?.dispose(),
        () => {}
      )
      index = undefined
    }
  }
}
