import type { SourceRef, TraceEvent } from './types.js'
import { combineSignals, decodeInput, readChunks, readRange, sliceOf, waitFor } from '../input.js'
import { SessionError } from '../types.js'
import { auditTask } from './core.js'
import { describe } from '../compression.js'
import { analyzeDetail } from './index.js'
import { searchTrace, inspectTrace, createTraceIndex, type TraceIndex } from './trajectory-reader.js'

// Bound the number of simultaneous Blob slices, including for multi-GiB logs.
export async function* commandInput(file: File, refs: SourceRef[]) {
  const chunkSize = 1024 * 1024
  for (let i = 0; i < refs.length; i += 64) {
    const batch = new Blob(refs.slice(i, i + 64).flatMap((ref) => [sliceOf(file, ref), '\n']))
    for (let start = 0; start < batch.size; start += chunkSize) {
      yield await readRange(batch, { byteStart: start, byteEnd: Math.min(start + chunkSize, batch.size) })
    }
  }
}

// Extract only the referenced rows from
// the original compressed stream. Preserve physical line numbers for inspection.
export async function extractEvent(
  chunks: AsyncIterable<Uint8Array<ArrayBuffer>>,
  event: TraceEvent
): Promise<{ file: File; event: TraceEvent }> {
  type Span = [number, number]
  const plan = auditTask()<{ spans: Span[]; size: number; refs: Span[]; parts: Span[] | null } | null>({
    select: event.refs.map((r) => [r.byteStart, r.byteEnd])
  })
  if (!plan) throw new SessionError('INPUT_READ')
  const parts: BlobPart[] = []
  let offset = 0,
    i = 0
  if (plan.size)
    for await (const chunk of readChunks(chunks)) {
      const limit = offset + chunk.length
      while (i < plan.spans.length) {
        const [start, end] = plan.spans[i]
        if (start >= limit) break
        parts.push(new Uint8Array(chunk.subarray(Math.max(0, start - offset), end - offset)))
        if (end > limit) break
        i++
      }
      if (i === plan.spans.length) break
      offset = limit
    }
  const source = new Blob(parts)
  if (source.size !== plan.size) throw new SessionError('INPUT_READ')
  const slices = plan.parts?.map(([start, end]) => source.slice(start, end)) ?? [source]
  const refs = plan.refs.map(([byteStart, byteEnd], n) => ({ ...event.refs[n], byteStart, byteEnd }))
  return { file: new File(slices, 'inspection.jsonl'), event: { ...event, refs } }
}

// Rust tracks physical lines across all chunks. Keep the fourth argument
// for callers of the previous batched API, without creating temporary Files.
export async function searchCompressed(
  chunks: AsyncIterable<Uint8Array<ArrayBuffer>>,
  query: string,
  signal: AbortSignal = new AbortController().signal,
  _batchBytes = 4 * 1024 ** 2
) {
  return searchTrace(chunks, query, signal)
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
      const signal = combineSignals(life.signal, cancel)
      signal.throwIfAborted()
      if (describe(file).compression !== 'none') return searchTrace(file, query, signal)
      index ??= createTraceIndex(file, { ...options, signal: life.signal }).catch((error) => {
        if (error.code !== 'RESOURCE_LIMIT') {
          index = undefined
          throw error
        }
        return undefined
      })
      // The index belongs to the reader. Abandon only this caller's wait.
      const pending = index
      const resident = await (cancel ? waitFor(() => pending, signal) : pending)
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
