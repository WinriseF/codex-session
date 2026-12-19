// The binding only owns the source stream and the Acorn parser. The
// current page's calls and session IDs are shared with timeline analysis.
import { SessionError, type Input, type Options } from '../types.js'
import { describe } from '../compression.js'
import { openTimeline } from '../timeline.js'
import { auditEngine } from './core.js'
import { ExecDecoder } from '../exec.js'
import { limit, type DetailJob, type bind } from '../wasm.js'
import type { SourceRef } from './types.js'

export function decodeExecSource(source: string, outerCallId: string) {
  return new ExecDecoder(auditEngine()).decode(source, outerCallId)
}

/** @internal Private reader state for one audit job. */
export function detailCollector(max = 64 * 1024 ** 2, mode?: Blob[] | 'selection') {
  const refs: SourceRef[] = []
  const restored = new Map<string, unknown>()
  let engine: ReturnType<typeof bind>, exec: ExecDecoder
  const job: DetailJob = {
    connect(reader) {
      engine = reader
      exec = new ExecDecoder(reader)
      reader.audit({ detail: mode === 'selection' ? { startSelection: max } : { start: max } })
    },
    consume(page, rows) {
      if (page && mode && mode !== 'selection') {
        // Blob rejects shared or resizable backing buffers in some browsers.
        const bytes =
          page.buffer instanceof ArrayBuffer && !page.buffer.resizable
            ? (page as Uint8Array<ArrayBuffer>)
            : new Uint8Array(page)
        mode.push(new Blob([bytes]))
      }
      let script = rows[0]?.script
      while (script) {
        exec.project(script.source, script.sequence, restored)
        script = engine.audit<typeof script | undefined>({ detail: 'next' })
      }
      const times: number[][] = []
      for (const row of rows) {
        let sequence = row.source
        if (Array.isArray(sequence)) {
          const [line, byteStart, byteEnd] = sequence
          sequence = refs.push({ line, byteStart, byteEnd })
        }
        if (row.missing && row.timestamp) {
          const at = Date.parse(row.timestamp)
          if (Number.isFinite(at)) times.push([sequence, at])
        }
      }
      if (times.length) engine.audit({ detail: { times } })
    }
  }
  return { refs, restored, job }
}

/** @internal File search uses the same input, limits and timestamps as a full audit. */
export async function readProjection(
  input: Input,
  options: Pick<Options, 'onProgress' | 'signal'> & { maxDecodedBytes?: number; maxRecordBytes?: number },
  mode?: Blob[] | 'selection'
) {
  const { signal, onProgress } = options
  const source = describe(input)
  const maxDecodedBytes = Math.min(
    limit(options.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  )
  const { refs, restored, job } = detailCollector(options.maxRecordBytes, mode)
  const db = await openTimeline({}, job)
  const analysis = await db
    .analyze({ ...source, maxDecodedBytes }, { signal, onProgress, maxDiagnostics: 1024 })
    .finally(() => db.dispose())
  const file = source.input instanceof File ? source.input : undefined
  if (!job.completed) throw new SessionError('WASM_RUNTIME')
  if (mode !== 'selection' && refs.length !== analysis.summary.recordCount)
    throw new SessionError('INPUT_READ')
  const task = job.completed
  return { file, analysis, refs, restored, task }
}

/** @internal Discard full detail before returning the requested projection. */
export async function selectPages<K extends 'paths' | 'commands'>(
  input: Input,
  mode: K,
  signal: AbortSignal | undefined,
  consume: (rows: { commands: string[]; paths: [string[], number[]][] }[K]) => void
) {
  const { task, analysis } = await readProjection(
    input,
    { signal, maxDecodedBytes: 8 * 1024 ** 3, maxRecordBytes: 512 * 1024 ** 2 },
    'selection'
  )
  if (task.audit<boolean>({ detail: mode })) {
    const { driveShell } = await import('./shell-analysis.js')
    await driveShell([], task.audit, undefined, signal)
  }
  for (;;) {
    signal?.throwIfAborted()
    const page = task.audit<Parameters<typeof consume>[0] | undefined>({ detail: 'page' })
    if (!page) return analysis.truncatedFields
    consume(page)
  }
}
