// Adapted from the MIT reference. See vendor/README.md.
import { hasTraceText, projectMessage } from './trajectory.js'

import { eventStatus, recordedDurationMs } from './activity-analysis.js'
import { asObject, asString, recordPayload, type CodexRecord } from './record-utils.js'

import {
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

export function projectDetailRecord(record: CodexRecord, bytes: number): CodexRecord {
  // Detach projected strings from the backing JSON line, including large snapshots.
  const row = { type: record.type, timestamp: record.timestamp, payload: auditPayload(record) }
  return bytes > 16384 ? structuredClone(row) : row
}
