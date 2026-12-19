// The binding only owns the source stream and the Acorn parser. The
// current page's calls and session IDs are shared with timeline analysis.
import { auditEngine } from './core.js'
import { ExecDecoder } from '../exec.js'
import type { DetailJob, bind } from '../wasm.js'
import { fixed } from './stream.js'
import type { SourceRef } from './types.js'

export function decodeExecSource(source: string, outerCallId: string) {
  return new ExecDecoder(auditEngine()).decode(source, outerCallId)
}

/** @internal Private reader state for one audit job. */
export function detailCollector(max = 64 * 1024 ** 2, snapshot?: Blob[]) {
  const refs: SourceRef[] = []
  const restored = new Map<string, unknown>()
  let engine: ReturnType<typeof bind>, exec: ExecDecoder
  const job: DetailJob = {
    connect(reader) {
      engine = reader
      exec = new ExecDecoder(reader)
      reader.audit({ detail: { start: max } })
    },
    consume(page, rows) {
      if (snapshot && page) snapshot.push(new Blob([fixed(page)]))
      let script = rows[0]?.script
      while (script) {
        exec.project(script.source, script.sequence, script.id, restored)
        script = engine.audit<typeof script | undefined>({ detail: 'next' })
      }
      const times: number[][] = []
      for (const row of rows) {
        const [line, byteStart, byteEnd] = row.source
        refs.push({ line, byteStart, byteEnd })
        if (row.missing && row.timestamp) {
          const at = Date.parse(row.timestamp)
          if (Number.isFinite(at)) times.push([refs.length, at])
        }
      }
      if (times.length) engine.audit({ detail: { times } })
    }
  }
  return { refs, restored, job }
}
