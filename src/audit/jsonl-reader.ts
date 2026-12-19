import { SessionError, type Input } from '../types.js'
import { bind, loadModule } from '../wasm.js'
import { createScheduler, pump } from '../input.js'
import type { RecordEnvelope } from './record-utils.js'
import { recordSink, type Header } from './stream.js'
export type Progress = (value: { bytesRead: number; records: number; diagnostics: number }) => void

// Same immutable File: no second read. Cloned scans and reopened Files
// compare decoded input bytes rather than trusting a path or timestamp.
const versions = new WeakMap<File, string>()
function remember(file: File, reader: ReturnType<typeof bind>) {
  const version = file.size + ':' + reader.fingerprint()
  versions.set(file, version)
  return version
}
export async function assertSource(file: File, expected: string, signal?: AbortSignal) {
  if (typeof expected !== 'string' || !expected.startsWith(file.size + ':xxh64:'))
    throw new SessionError('SOURCE_MISMATCH')
  let actual = versions.get(file)
  if (!actual) {
    const reader = bind(await loadModule({}), {}, 'compaction')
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

// Preserve the physical record index for joins even when the body is skipped.
export async function visitJsonlFile(
  file: Input,
  visit: (record: RecordEnvelope) => void,
  progress: Progress | undefined,
  signal: AbortSignal | undefined,
  body: ((row: Header) => boolean) | undefined,
  project: (header: Header, data: Uint8Array<ArrayBuffer>) => void
) {
  const headers = bind(await loadModule({}), {}, body ? 'headers' : 'compaction')
  const scheduler = createScheduler()
  let diagnosticCount = 0,
    records = 0
  const sink = recordSink(
    (e) => {
      if (e.parseError) diagnosticCount++
      visit(e)
      records++
    },
    512 * 1024 ** 2,
    body ?? (() => true),
    project
  )
  const notify = (bytesRead: number) => progress?.({ bytesRead, records, diagnostics: diagnosticCount })
  function feed(bytes?: Uint8Array): undefined {
    sink.consume(bytes, headers.feed(bytes) as Header[] | undefined)
  }
  try {
    for await (const _ of pump(
      body || !(file instanceof File) ? file : { input: file, compression: 'none' },
      signal ?? new AbortController().signal,
      { feed, capacity: headers.capacity },
      scheduler,
      notify
    ))
      throw new SessionError('WASM_RUNTIME')
    feed()
    notify(scheduler.bytesRead)
    return {
      diagnosticCount,
      sourceFingerprint: body || !(file instanceof File) ? undefined : remember(file, headers)
    }
  } finally {
    sink.release()
  }
}
