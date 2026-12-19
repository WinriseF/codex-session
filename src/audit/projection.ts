// The binding only owns the source stream and the Acorn parser. The
// current page's calls and session IDs are shared with timeline analysis.
import { auditEngine } from './core.js'
import { ExecDecoder } from '../exec.js'
import type { DetailJob, bind } from '../wasm.js'
import { compactImages } from './images.js'
import { fixed, recordSink } from './stream.js'
import type { SourceRef } from './types.js'

export function decodeExecSource(source: string, outerCallId: string) {
  return new ExecDecoder(auditEngine()).decode(source, outerCallId)
}

const encoder = new TextEncoder()

/** @internal Private reader state for one audit job. */
export function detailCollector(max = 64 * 1024 ** 2, snapshot?: Blob[]) {
  const refs: SourceRef[] = []
  const restored = new Map<string, unknown>()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let engine: ReturnType<typeof bind>, exec: ExecDecoder
  const sink = recordSink(
    ({ sourceRef }) => refs.push(sourceRef),
    max,
    (r) => !!r.body,
    (row, bytes) => {
      const { sequence, timestamp, payloadType: sub } = row
      if (
        bytes.length >= 65536 &&
        row.type === 'response_item' &&
        (sub === 'message' || sub?.endsWith('_output'))
      ) {
        const small = compactImages(bytes, decoder)
        if (small !== undefined) bytes = encoder.encode(small)
      }
      const script = engine.detailBody<[string, string]>(
        bytes,
        sequence,
        timestamp ? Date.parse(timestamp) : NaN
      )
      if (script) exec.project(script[1], sequence, script[0], restored)
    }
  )
  const job: DetailJob = {
    connect(reader) {
      engine = reader
      exec = new ExecDecoder(reader, true, false, false)
      reader.audit({ detail: { start: max } })
    },
    consume(page, rows, historyPage) {
      if (snapshot && page) snapshot.push(new Blob([fixed(page)]))
      sink.consume(
        page,
        rows.map(({ body, source, kind, timestamp, diagnostic, sub }) => ({
          ...source,
          type: kind,
          body,
          timestamp: timestamp ?? null,
          diagnostic,
          payloadType: sub ?? null
        })),
        historyPage
      )
    }
  }
  return { refs, restored, job, release: sink.release }
}
