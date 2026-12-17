// Adapted from the MIT reference. See vendor/README.md.
import type { SourceRef } from './types.js'
export type CodexRecord = { type: string; timestamp?: string; payload?: unknown; [key: string]: unknown }
export type UnknownRecord = Record<string, unknown>

export type ScanImages = Map<string, { type: string; start: number; bytes: number }>

export type RecordEnvelope = {
  toolDurationMs?: number
  history?: [number, number]
  scanImages?: ScanImages
  lineEnd?: number
  sequence: number
  sourceRef: SourceRef
  record?: CodexRecord
  parseError?: string
}

export function isObject(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asObject(value: unknown): UnknownRecord | undefined {
  return isObject(value) ? value : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function parseJsonObject(value: unknown): UnknownRecord | undefined {
  if (isObject(value)) return value
  // Shell and exec source are common. Only an object can replace raw input.
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return
  try {
    return asObject(JSON.parse(value))
  } catch {
    return
  }
}

export function extractText(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value))
    return value
      .map((item) => extractText(item, depth + 1))
      .filter(Boolean)
      .join('\n')
  if (!isObject(value)) return ''

  for (const key of ['text', 'message', 'content', 'output']) {
    if (key in value) {
      const text = extractText(value[key], depth + 1)
      if (text) return text
    }
  }
  return ''
}

export function recordPayload(record: CodexRecord): UnknownRecord {
  return asObject(record.payload) ?? {}
}

export function messageAttachmentCount(payload: UnknownRecord) {
  const blocks = Array.isArray(payload.content)
    ? payload.content.filter((item) => /image|file/.test(String(asObject(item)?.type))).length
    : 0
  return (
    blocks +
    [payload.images, payload.local_images].reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)
  )
}

// Keep the turn boundaries sent to the trajectory and compaction scans identical.
export function turnBoundary(recordType: string | undefined, payloadType: unknown) {
  if (recordType === 'turn_context') return 'context'
  if (recordType !== 'event_msg') return
  if (payloadType === 'task_started') return 'start'
  if (payloadType === 'task_complete') return 'end'
  if (payloadType === 'turn_aborted') return 'abort'
}
