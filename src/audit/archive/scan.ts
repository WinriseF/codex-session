// Adapted from the MIT reference. See vendor/README.md.
import { auditTask } from '../core.js'
import { visitJsonlFile } from '../jsonl-reader.js'
import {
  asString,
  extractText,
  messageAttachmentCount,
  recordPayload,
  turnBoundary
} from '../record-utils.js'
import { toolCallId } from '../tool-record.js'
import type {
  SessionCompressionRecord as Entry,
  SessionCompressionRuleId as Rule,
  SessionCompressionRuleStat,
  SessionCompressionScan
} from '../types.js'
import { recordKind, recordLabel, recordPreview } from './preview.js'
import { defaults, rules } from './rules.js'
import { jsonBytes, scanRecord } from './transform.js'

export type Progress = Parameters<typeof visitJsonlFile>[2]

const contextKeys = ['collaboration_mode', 'permission_profile', 'file_system_sandbox_policy']
type RuleStats = Partial<Record<Rule, Omit<SessionCompressionRuleStat, 'id'>>>
type Decision = {
  turn: number
  fields: number[]
  actions: Rule[]
  pair: [number, number, number] | null
}
type Fact = {
  category: Entry['kind']
  size: number
  media?: number
  mediaBytes?: number
  sensitive?: boolean
  longest?: number
  snapshot?: boolean
  history?: number
  metadata?: number
  seq: number
  kind: string
  id?: number
  anchor: boolean
  mirror: boolean
  protected?: boolean
  message?: string
  token?: string
  developer?: string
  limits?: string
  context?: (string | undefined)[]
}

// Bind byte ranges to the original immutable File and row only. A cloned
// scan or a different File transparently falls back to the full record.
type Range = { start: number; end: number; interior: [number, number] }
const histories = new WeakMap<File, WeakMap<Entry, Range>>()

/** @internal */
export function historyRange(file: File, row: Entry) {
  const range = histories.get(file)?.get(row)
  if (range && range.start === row.ref.byteStart && range.end === row.ref.byteEnd) return range.interior
}

export async function scanSessionCompression(
  file: File,
  progress?: Progress,
  signal?: AbortSignal
): Promise<SessionCompressionScan> {
  const rows: Entry[] = []
  const ranges = histories.get(file) ?? new WeakMap<Entry, Range>()
  histories.set(file, ranges)
  const names = new Map<string, string>()
  const task = auditTask()
  const ids = new Map<string, number>()
  const batch: Fact[] = []
  let turn = 0,
    weight = 0
  function flush() {
    if (!batch.length) return
    const decisions = task<Decision[]>({ compaction: [defaults.threshold, batch] })
    for (const [i, d] of decisions.entries()) {
      const row = rows[batch[i].seq - 1]
      row.turn = turn = d.turn
      row.actions = d.actions
      if (row.recordType === 'turn_context') row.fields = d.fields.map((k) => contextKeys[k])
      if (d.pair) {
        const [event, message, bytes] = d.pair
        rows[event - 1].mirrorOf = message
        if (bytes) rows[event - 1].actions.push('event-messages')
      }
    }
    batch.length = 0
    weight = 0
  }
  const { diagnosticCount, sourceFingerprint } = await visitJsonlFile(
    file,
    ({ record, history, scanImages, sourceRef: ref, lineEnd, sequence, parseError }) => {
      const p = record ? recordPayload(record) : {}
      const type = asString(p.type)
      const kind = record ? recordKind(record) : 'invalid'
      const event = record?.type === 'event_msg'
      const id = asString(p.turn_id)
      if (id && !ids.has(id)) ids.set(id, ids.size + 1)
      const tool = kind === 'tool-call' || kind === 'tool-result'
      const fact: Fact = {
        seq: sequence,
        category: kind,
        size: ref.byteEnd - ref.byteStart,
        id: id ? ids.get(id) : undefined,
        kind: turnBoundary(record?.type, type) ?? (kind === 'user' || kind === 'assistant' ? kind : 'other'),
        anchor: tool || kind === 'token',
        mirror: event
      }
      const row: Entry = {
        id: 'record-' + sequence,
        sequence,
        ref,
        end: lineEnd ?? ref.byteEnd,
        line: ref.line,
        turn: 0,
        kind,
        mediaBytes: 0,
        media: [],
        label: record ? recordLabel(record, kind) : '无法解析',
        detail: record ? recordPreview(record, kind, scanImages) : parseError,
        timestamp: record?.timestamp,
        byteSize: fact.size,
        recordType: record?.type,
        payloadType: type,
        actions: []
      }
      if (record) {
        const { media, mediaBytes, longest, sensitive, metadataHasMedia, historyBytes } = scanRecord(
          record,
          scanImages
        )
        row.media = media
        fact.media = media.length
        fact.mediaBytes = row.mediaBytes = mediaBytes
        fact.longest = row.longest = longest
        fact.sensitive = sensitive
        if (tool) {
          row.callId = toolCallId(p, sequence)
          row.toolName = asString(p.name)
        }
        if (
          record.type === 'world_state' ||
          (record.type === 'event_msg' && type === 'thread_settings_applied')
        )
          fact.snapshot = true
        if (record.type === 'turn_context') fact.context = contextKeys.map((k) => JSON.stringify(p[k]))
        fact.history = historyBytes
        // Audit compares direct tool calls byte-for-byte, including passthrough metadata.
        const metadata = p.internal_chat_message_metadata_passthrough
        if (kind !== 'tool-call' && metadata !== undefined && !metadataHasMedia)
          fact.metadata = jsonBytes(metadata)
        if (kind === 'developer') fact.developer = JSON.stringify(p)
        if (event && type === 'token_count') {
          fact.token = JSON.stringify(p)
          fact.limits = JSON.stringify(p.rate_limits)
        }
      }
      if (kind === 'user' || kind === 'assistant') {
        const text = event ? asString(p.message) : extractText(p.content)
        if (text && text.length <= 256 * 1024) {
          fact.message = JSON.stringify(text)
          fact.protected = !!(messageAttachmentCount(p) || row.media.length)
        }
      }
      // Detach previews that could otherwise retain a large decoded JSON string.
      const saved = row.byteSize > 8192 ? structuredClone(row) : row
      if (saved.callId !== undefined && saved.toolName) names.set(saved.callId, saved.toolName)
      if (history && fact.history && history[1] - history[0] >= 65536)
        ranges.set(saved, { start: ref.byteStart, end: ref.byteEnd, interior: history })
      rows.push(saved)
      batch.push(fact)
      weight += row.byteSize
      if (batch.length >= 256 || weight >= 1024 * 1024) flush()
    },
    progress,
    signal
  )
  flush()
  // A result can precede its call in the source.
  for (const row of rows) {
    if (!row.callId || row.toolName) continue
    row.toolName = names.get(row.callId)
    if (row.toolName) row.label = (row.kind === 'tool-call' ? '工具调用 · ' : '工具结果 · ') + row.toolName
  }
  const stats = task<RuleStats>('ruleStats')
  return {
    sourceFingerprint: sourceFingerprint!,
    rows,
    turnCount: turn,
    invalidRecords: diagnosticCount,
    rules: (Object.keys(rules) as Rule[]).map((id) => ({
      id,
      affectedRecords: 0,
      occurrences: 0,
      candidateBytes: 0,
      ...stats[id]
    }))
  }
}
