import { indexedRecords, type IndexedRecord } from '../index.js'
import type { RecordEnvelope, CodexRecord } from './record-utils.js'
export type Progress = (value: { bytesRead: number; records: number; diagnostics: number }) => void

// Preserve the physical record index for joins even when the body is skipped.
export async function visitJsonlFile(
  file: File,
  visit: (record: RecordEnvelope) => void,
  progress?: Progress,
  signal?: AbortSignal,
  body?: (row: IndexedRecord) => boolean
) {
  let diagnosticCount = 0,
    records = 0
  for await (const row of indexedRecords(file, {
    signal,
    maxRecordBytes: 512 * 1024 ** 2,
    onProgress: (bytesRead) => progress?.({ bytesRead, records, diagnostics: diagnosticCount })
  })) {
    const { line, sequence, byteStart, byteEnd, lineEnd, type, timestamp, payloadType } = row
    const envelope: RecordEnvelope = { sequence, lineEnd, sourceRef: { line, byteStart, byteEnd } }
    if (type === null) {
      diagnosticCount++
      envelope.parseError = row.diagnostic
    } else if (body && !body(row))
      envelope.record = {
        type,
        timestamp: timestamp ?? undefined,
        payload: { type: payloadType ?? undefined }
      }
    else envelope.record = (await row.read()) as CodexRecord
    visit(envelope)
    records++
  }
  return { diagnosticCount }
}
