// Adapted from the MIT reference. See vendor/README.md.
import { auditTask } from '../core.js'
import { visitJsonlFile } from '../jsonl-reader.js'
import { asString, extractText, messageAttachmentCount, recordPayload } from '../record-utils.js'
import { toolCallId } from '../tool-record.js'
import type {
  SessionCompressionRecord as Entry,
  SessionCompressionRuleId as Rule,
  SessionCompressionScan
} from '../types.js'
import { recordKind, recordLabel, recordPreview } from './preview.js'
import { defaults, rules } from './rules.js'
import { jsonBytes, processRecord } from './transform.js'

export type Progress = Parameters<typeof visitJsonlFile>[2]

const contextKeys = ['collaboration_mode', 'permission_profile', 'file_system_sandbox_policy']
type Decision = {
  turn: number
  fields: number[]
  actions: Rule[]
  pair: [number, number, number] | null
}
type Fact = {
  category: Entry['kind']
  size: number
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

export async function scanSessionCompression(
  file: File,
  progress?: Progress,
  signal?: AbortSignal
): Promise<SessionCompressionScan> {
  const rows: Entry[] = []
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
  const { diagnosticCount } = await visitJsonlFile(
    file,
    ({ record, sourceRef: ref, lineEnd, sequence, parseError }) => {
      const p = record ? recordPayload(record) : {}
      const type = asString(p.type)
      const kind = record ? recordKind(record) : 'invalid'
      const event = record?.type === 'event_msg'
      const id = asString(p.turn_id)
      if (id && !ids.has(id)) ids.set(id, ids.size + 1)
      const fact: Fact = {
        seq: sequence,
        category: kind,
        size: ref.byteEnd - ref.byteStart,
        id: id ? ids.get(id) : undefined,
        kind:
          event && type === 'task_started'
            ? 'start'
            : event && type === 'turn_aborted'
              ? 'abort'
              : event && type === 'task_complete'
                ? 'end'
                : record?.type === 'turn_context'
                  ? 'context'
                  : kind === 'user' || kind === 'assistant'
                    ? kind
                    : 'other',
        anchor: kind === 'tool-call' || kind === 'tool-result' || kind === 'token',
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
        detail: record ? recordPreview(record, kind) : parseError,
        timestamp: record?.timestamp,
        byteSize: ref.byteEnd - ref.byteStart,
        recordType: record?.type,
        payloadType: type,
        actions: []
      }
      if (record) {
        const { media, mediaBytes, longest, sensitive, metadataHasMedia } = processRecord(record)
        Object.assign(row, { media, mediaBytes, longest })
        if (kind === 'tool-call' || kind === 'tool-result') {
          row.callId = toolCallId(p, sequence)
          row.toolName = asString(p.name)
          if (row.toolName) names.set(structuredClone(row.callId), structuredClone(row.toolName))
        }
        if (
          record.type === 'world_state' ||
          (record.type === 'event_msg' && type === 'thread_settings_applied')
        )
          fact.snapshot = true
        if (record.type === 'turn_context') fact.context = contextKeys.map((k) => JSON.stringify(p[k]))
        if (record.type === 'compacted' && p.replacement_history !== undefined)
          fact.history = jsonBytes(p.replacement_history)
        // Audit compares direct tool calls byte-for-byte, including passthrough metadata.
        const metadata = p.internal_chat_message_metadata_passthrough
        if (kind !== 'tool-call' && metadata !== undefined && !metadataHasMedia)
          fact.metadata = jsonBytes(metadata)
        if (kind === 'developer') fact.developer = JSON.stringify(p)
        if (event && type === 'token_count') {
          fact.token = JSON.stringify(p)
          fact.limits = JSON.stringify(p.rate_limits)
        }
        Object.assign(fact, { longest, mediaBytes, media: media.length, sensitive })
      }
      if (kind === 'user' || kind === 'assistant') {
        const text = event ? asString(p.message) : extractText(p.content)
        if (text && text.length <= 256 * 1024) {
          fact.message = JSON.stringify(text)
          fact.protected = !!(messageAttachmentCount(p) || row.media.length)
        }
      }
      rows.push(structuredClone(row))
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
  const stats = task<Partial<Record<Rule, Omit<SessionCompressionScan['rules'][number], 'id'>>>>('ruleStats')
  return {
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
