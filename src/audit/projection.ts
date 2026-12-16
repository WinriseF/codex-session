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
  if (record.type === 'session_meta') {
    const {
      id,
      session_id,
      cwd,
      timestamp,
      cli_version,
      model,
      forked_from_id,
      parent_session_id,
      source,
      thread_source,
      originator
    } = payload
    return {
      id,
      session_id,
      cwd,
      timestamp,
      cli_version,
      model,
      forked_from_id,
      parent_session_id,
      source,
      thread_source,
      originator,
      git: { branch: asObject(payload.git)?.branch }
    }
  }
  if (record.type === 'turn_context')
    return { turn_id: payload.turn_id, cwd: payload.cwd, model: payload.model }
  if (record.type === 'token_usage_record') {
    const { response_id, turn_id, usage, thread_token_usage, model } = payload
    return { response_id, turn_id, usage, thread_token_usage, model }
  }
  if (record.type === 'event_msg') {
    if (type === 'token_count') {
      const info = asObject(payload.info)
      if (!info) return { type }
      const { total_token_usage, last_token_usage, model_context_window } = info
      return { type, info: { total_token_usage, last_token_usage, model_context_window } }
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
    const { status, exitCode, sessionId, cellId, output } = parseToolResult(value)
    const duration = recordedDurationMs(value, output)
    const result = {
      output: processOutputPreview(output),
      status,
      is_error: status === 'failed',
      exit_code: exitCode,
      session_id: sessionId,
      cell_id: cellId,
      wall_time_seconds: duration === undefined ? undefined : duration / 1000
    }
    return { type, call_id: payload.call_id, id: payload.id, result }
  }
  if (type === 'web_search_call')
    return { type, action: payload.action, status: parseToolResult(payload).status }
  return { type, role: asString(payload.role) }
}

export function projectDetailRecord(record: CodexRecord): CodexRecord {
  // Detach projected strings from the backing JSON line, including large snapshots.
  return structuredClone({ type: record.type, timestamp: record.timestamp, payload: auditPayload(record) })
}
