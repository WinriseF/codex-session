// Adapted from the MIT reference. See vendor/README.md.
import { decodeExecSource, type ExecDecodeResult } from '../exec.js'
import { hasTraceText, projectMessage } from './trajectory.js'

import { eventStatus, recordedDurationMs } from './activity-analysis.js'
import { asObject, asString, recordPayload, type CodexRecord, type RecordEnvelope } from './record-utils.js'

import {
  isCommandTool,
  toolCallId,
  toolCallInput,
  toolLeafName,
  isResponseToolCallType,
  isResponseToolOutputType,
  parseToolResult,
  processOutputPreview,
  toolResultValue
} from './tool-record.js'

function auditPayload(record: CodexRecord) {
  const payload = recordPayload(record)
  const type = asString(payload.type)
  if (hasTraceText(record.type, type)) return projectMessage(record)
  // Token reconciliation and metadata are already available in Rust.
  if (record.type === 'session_meta') return { cwd: payload.cwd }
  if (record.type === 'turn_context')
    return { turn_id: payload.turn_id, cwd: payload.cwd, model: payload.model }
  if (record.type === 'token_usage_record') return { turn_id: payload.turn_id }
  if (record.type === 'event_msg') {
    if (type === 'token_count') {
      const info = asObject(payload.info)
      if (!info) return { type }
      return { type, info: { model_context_window: info.model_context_window } }
    }
    if (type === 'task_started') return { type, turn_id: payload.turn_id, started_at: payload.started_at }
    if (type === 'task_complete' || type === 'turn_aborted') {
      const { turn_id, duration_ms, time_to_first_token_ms } = payload
      return { type, turn_id, duration_ms, time_to_first_token_ms }
    }
    if (
      type === 'exec_command_end' ||
      type === 'mcp_tool_call_end' ||
      type === 'web_search_end' ||
      type === 'patch_apply_end'
    ) {
      const invocation = asObject(payload.invocation)
      const duration = asObject(payload.duration)
      return {
        type,
        turn_id: payload.turn_id,
        call_id: payload.call_id,
        status: eventStatus(payload),
        ...(type === 'patch_apply_end' && { changes: payload.changes, success: payload.success }),
        duration: duration && { secs: duration.secs, nanos: duration.nanos },
        invocation: invocation && { server: invocation.server, tool: invocation.tool }
      }
    }
    return { type }
  }
  if (record.type !== 'response_item') return
  if (isResponseToolCallType(type) || type === 'tool_search_call') return payload
  if (isResponseToolOutputType(type) || type === 'tool_search_output') {
    const value = toolResultValue(payload)
    const parsed = parseToolResult(value)
    const duration = recordedDurationMs(value, parsed.output)
    parsed.output = processOutputPreview(parsed.output)
    return { type, call_id: payload.call_id, id: payload.id, parsed, duration }
  }
  if (type === 'web_search_call')
    return { type, action: payload.action, status: parseToolResult(payload).status }
  return { type, role: asString(payload.role) }
}

// Only renderProcess consumes the projected output string. The graph uses
// status, timing and handles, and inspection reads the original byte range.
// Rust links to the first direct call. An outer exec with several children
// shares evidence but never assigns its combined output to a single run.
export function detailCollector(records: RecordEnvelope[]) {
  const memo = new Map<string, { source: string; batch: ExecDecodeResult }>()
  const omit = new Map<string, boolean>()
  function decodeExec(source: string, id: string) {
    const hit = memo.get(id)
    if (hit?.source === source) return hit.batch.calls
    const batch = decodeExecSource(source, id)
    memo.set(id, { source, batch })
    return batch.calls
  }
  function trimResult(p: Record<string, unknown>, sequence: number) {
    const type = asString(p.type)
    if (!isResponseToolOutputType(type) && !isResponseToolCallType(type)) return
    const id = toolCallId(p, sequence)
    // Nested identifiers end in :ordinal. Keep ambiguous and out-of-order results.
    if (!id || id.includes(':')) return
    if (isResponseToolOutputType(type)) {
      if (omit.get(id)) (p.parsed as ReturnType<typeof parseToolResult>).output = ''
    } else if (!omit.has(id)) {
      let discard = false
      if (type === 'custom_tool_call' && asString(p.name)?.toLowerCase() === 'exec') {
        const input = toolCallInput(p, type)
        if (typeof input === 'string') {
          const calls = decodeExec(input, id)
          const single = calls.length === 1 ? calls[0].name : undefined
          discard =
            !single ||
            (!single.includes('__') &&
              !isCommandTool(single) &&
              !['wait', 'write_stdin', 'poll'].includes(toolLeafName(single)))
        }
      }
      omit.set(id, discard)
    }
  }
  function visit(row: RecordEnvelope) {
    const { record, sourceRef } = row
    if (record) {
      const projected = { type: record.type, timestamp: record.timestamp, payload: auditPayload(record) }
      if (projected.type === 'response_item' && projected.payload) trimResult(projected.payload, row.sequence)
      // Detach strings from their large input line after trimming unused output.
      row.record = sourceRef.byteEnd - sourceRef.byteStart > 16384 ? structuredClone(projected) : projected
    }
    records.push(row)
  }
  return { memo, decodeExec, visit }
}
