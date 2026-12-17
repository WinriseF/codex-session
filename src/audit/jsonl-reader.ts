import { SessionError } from '../types.js'
import { bind, loadModule } from '../wasm.js'
import { createScheduler, pump } from '../input.js'
import type { RecordEnvelope } from './record-utils.js'
import { recordSink, type Header } from './stream.js'
export type Progress = (value: { bytesRead: number; records: number; diagnostics: number }) => void

// Preserve the physical record index for joins even when the body is skipped.
export async function visitJsonlFile(
  file: File,
  visit: (record: RecordEnvelope) => void,
  progress?: Progress,
  signal?: AbortSignal,
  body?: (row: Header) => boolean
) {
  const headers = bind(await loadModule({}), {}, body ? 'headers' : 'compaction')
  const scheduler = createScheduler()
  let diagnosticCount = 0,
    records = 0
  const sink = recordSink(
    (e) => {
      if (!e.record) diagnosticCount++
      visit(e)
      records++
    },
    512 * 1024 ** 2,
    body ?? (() => true),
    body ? 'search' : 'scan'
  )
  const notify = (bytesRead: number) => progress?.({ bytesRead, records, diagnostics: diagnosticCount })
  function feed(bytes?: Uint8Array): undefined {
    sink.consume(bytes, headers.feed(bytes) as Header[] | undefined)
  }
  try {
    for await (const _ of pump(
      { input: file, compression: 'none' },
      signal ?? new AbortController().signal,
      { feed, capacity: headers.capacity },
      scheduler,
      notify
    ))
      throw new SessionError('WASM_RUNTIME')
    if (scheduler.bytesRead !== file.size) throw new SessionError('INPUT_READ')
    feed()
    notify(scheduler.bytesRead)
    return { diagnosticCount }
  } finally {
    sink.release()
  }
}
