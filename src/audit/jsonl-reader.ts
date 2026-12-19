import { SessionError, type Input } from '../types.js'
import { auditEngine } from './core.js'
import { createScheduler, pump } from '../input.js'
export type Progress = (value: { bytesRead: number; records: number; diagnostics: number }) => void

// Same immutable File: no second read. Cloned scans and reopened Files
// compare decoded input bytes rather than trusting a path or timestamp.
const versions = new WeakMap<File, string>()
function remember(file: File, reader: ReturnType<typeof auditEngine>) {
  const version = file.size + ':' + reader.fingerprint()
  versions.set(file, version)
  return version
}
export async function assertSource(file: File, expected: string, signal?: AbortSignal) {
  if (typeof expected !== 'string' || !expected.startsWith(file.size + ':xxh64:'))
    throw new SessionError('SOURCE_MISMATCH')
  let actual = versions.get(file)
  if (!actual) {
    const reader = auditEngine()
    function feed(data?: Uint8Array): undefined {
      if (data) reader.fingerprint(data)
    }
    for await (const _ of pump(
      { input: file, compression: 'none' },
      signal ?? new AbortController().signal,
      { feed, capacity: reader.capacity },
      createScheduler()
    ))
      throw new SessionError('WASM_RUNTIME')
    actual = remember(file, reader)
  }
  if (actual !== expected) throw new SessionError('SOURCE_MISMATCH')
}

type Scanned<T> = {
  row: T
  history?: [number, number]
  line: number
  byteStart: number
  byteEnd: number
  lineEnd: number
  diagnostic?: string
}

export async function visitJsonlFile<T>(
  file: Input,
  reader: ReturnType<typeof auditEngine>,
  signal?: AbortSignal,
  visit?: (record: Scanned<T>) => void,
  progress?: Progress
) {
  const scheduler = createScheduler()
  let diagnosticCount = 0,
    records = 0
  function feed(bytes?: Uint8Array): undefined {
    const rows = reader.rows<Scanned<T>>(bytes)
    if (rows && visit)
      for (const row of rows) {
        if (row.diagnostic) diagnosticCount++
        records++
        visit(row)
      }
  }
  const notify = (bytesRead: number) => progress?.({ bytesRead, records, diagnostics: diagnosticCount })
  for await (const _ of pump(
    visit && file instanceof File ? { input: file, compression: 'none' } : file,
    signal ?? new AbortController().signal,
    { feed, capacity: reader.capacity },
    scheduler,
    progress ? notify : undefined
  ))
    throw new SessionError('WASM_RUNTIME')
  feed()
  notify(scheduler.bytesRead)
  return {
    diagnosticCount,
    sourceFingerprint: visit && file instanceof File ? remember(file, reader) : undefined
  }
}
