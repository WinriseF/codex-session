// The binding only owns the source stream and the Acorn parser. The
// current page's calls and session IDs are shared with timeline analysis.
import { auditEngine } from './core.js'
import { ExecDecoder, type ExecDecodeResult } from '../exec.js'
import type { DetailJob, bind } from '../wasm.js'
import { compactImages } from './images.js'
import { fixed, recordSink } from './stream.js'
import type { SourceRef } from './types.js'

export function decodeExecSource(source: string, outerCallId: string) {
  return new ExecDecoder(auditEngine()).decode(source, outerCallId)
}

type Hint = { exec?: [string, string]; sessionId?: string; native?: [string, string | null][] }
const encoder = new TextEncoder()

/** @internal Private reader state for one audit job. */
export function detailCollector(max = 64 * 1024 ** 2, snapshot?: Blob[]) {
  const refs: SourceRef[] = []
  const restored = new Map<string, unknown>()
  const native = new Map<number, [string, string | null][]>()
  const calls = new Map<number, ExecDecodeResult>()
  const sessions = new Map<number, string>()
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
      const hint = engine.detailBody<Hint>(bytes, sequence, timestamp ? Date.parse(timestamp) : NaN)
      if (hint?.sessionId) sessions.set(sequence, hint.sessionId)
      if (hint?.native) native.set(sequence, hint.native)
      if (hint?.exec) {
        const [id, script] = hint.exec
        const batch = exec.decode(script, id)
        calls.set(sequence, batch)
        const children = batch.calls.map((c) => {
          if (c.fromStore) restored.set(c.id, c.input)
          return { name: c.name, input: c.input ?? c.inputSource, stored: c.fromStore }
        })
        engine.detailBody(
          encoder.encode(
            JSON.stringify({
              calls: children,
              alias: batch.sessionAlias,
              partial: batch.partial,
              diagnostics: batch.diagnostics
            })
          ),
          0
        )
      }
    }
  )
  const job: DetailJob = {
    connect(reader) {
      engine = reader
      exec = new ExecDecoder(reader, true, false, false)
      reader.audit({ detail: { start: max } })
    },
    consume(page, rows, historyPage) {
      calls.clear()
      native.clear()
      sessions.clear()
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
    },
    nativeAt: (seq) => native.get(seq),
    execAt: (seq) => calls.get(seq),
    sessionAt: (seq) => sessions.get(seq)
  }
  return { refs, restored, job, release: sink.release }
}
