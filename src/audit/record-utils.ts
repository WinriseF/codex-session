// Adapted from the MIT reference. See vendor/README.md.
import { SessionError } from '../types.js'
import type { SourceRef } from './types.js'
export type CodexRecord = { type: string; timestamp?: string; payload?: unknown; [key: string]: unknown }
export type UnknownRecord = Record<string, unknown>

export type ScanImages = Map<string, { type: string; start: number; bytes: number }>

// The SDK targets Node 24 and desktop Workers. Older runtimes must not
// silently round a numeric token while editing an unrelated field.
const numericJSON = JSON as JSON & {
  rawJSON?: (source: string) => unknown
  isRawJSON?: (value: unknown) => boolean
}

// Only ordinary integers up to 15 digits always survive a JSON round trip.
// This is a fast negative check, never used to tokenize or modify a string.
const needsSource = /[:,\[]\s*(?:-0|-?\d{16}|-?\d+[.eE])/

export function parseCompactionRecord(text: string): CodexRecord {
  if (!needsSource.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    const literal = context?.source
    if (literal === String(value)) return value
    if (literal === undefined || !numericJSON.rawJSON || !numericJSON.isRawJSON)
      throw new SessionError('UNSAFE_INTEGER')
    return numericJSON.rawJSON(literal)
  })
}

export function isRawNumber(value: object): value is { rawJSON: string } {
  return Object.hasOwn(value, 'rawJSON') && numericJSON.isRawJSON?.(value) === true
}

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
