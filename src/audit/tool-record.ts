// Adapted from the MIT reference. See vendor/README.md.
function stripAnsi(text: string) {
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
}
import { asBoolean, asNumber, asObject, asString, extractText, parseJsonObject } from './record-utils.js'
import { resultHandles, type Alias } from '../tool-handles.js'
import type { EventStatus } from './types.js'

const COMMAND_TOOLS = new Set(['exec_command', 'shell_command', 'local_shell_call'])
const RESPONSE_TOOL_CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call'])
const RESPONSE_TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'local_shell_call_output'
])

function asIdentifier(value: unknown) {
  return typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : undefined
}

function resultObjects(value: unknown) {
  const root = asObject(value)
  return [root, asObject(root?.output), asObject(root?.result), asObject(root?.data)].filter(
    (item): item is Record<string, unknown> => Boolean(item)
  )
}

export function toolLeafName(name: string) {
  return (
    name
      .trim()
      .toLowerCase()
      .split(/__|[.:/]/)
      .filter(Boolean)
      .at(-1) ?? name.trim().toLowerCase()
  )
}

export function isCommandTool(name: string) {
  return COMMAND_TOOLS.has(toolLeafName(name))
}

export function isResponseToolCallType(type?: string): type is string {
  return Boolean(type && RESPONSE_TOOL_CALL_TYPES.has(type))
}

export function isResponseToolOutputType(type?: string): type is string {
  return Boolean(type && RESPONSE_TOOL_OUTPUT_TYPES.has(type))
}

export function toolCallId(payload: Record<string, unknown>, sequence: number) {
  return asString(payload.call_id) ?? asString(payload.id) ?? `missing-call-id-${sequence}`
}

export function toolCallInput(payload: Record<string, unknown>, itemType: string) {
  if (itemType === 'local_shell_call') return payload.action ?? payload
  const raw = payload.arguments ?? payload.input ?? payload.params
  return parseJsonObject(raw) ?? raw
}

export function toolResultValue(payload: Record<string, unknown>) {
  return 'output' in payload ? payload : (payload.result ?? payload)
}

export function toolIdentifiers(value: unknown) {
  const object = asObject(value)
  return {
    sessionId: asIdentifier(object?.session_id) ?? asIdentifier(object?.sessionId),
    cellId: asIdentifier(object?.cell_id) ?? asIdentifier(object?.cellId)
  }
}

export function processOutputPreview(output: string) {
  const limit = 300_000
  return output.length > limit ? `${output.slice(0, limit)}\n... 批次输出过长，已截断` : output
}

export function parseToolResult(value: unknown, alias?: Alias) {
  const objects = resultObjects(value)
  const text = stripAnsi(extractText(value))
  const explicitError = objects
    .map((item) => asBoolean(item.is_error) ?? asBoolean(item.isError))
    .find((item) => item !== undefined)
  const success = objects.map((item) => asBoolean(item.success)).find((item) => item !== undefined)
  const structuredExitCode = objects
    .map((item) => asNumber(item.exit_code) ?? asNumber(item.exitCode))
    .find((item) => item !== undefined)
  const textExitCode = Number(
    text.match(/(?:exit[_ ]code|exited with code)["'=:\s]+(-?\d+)/i)?.[1] ?? Number.NaN
  )
  const exitCode = structuredExitCode ?? (Number.isFinite(textExitCode) ? textExitCode : undefined)
  const blocks = asObject(value)?.output ?? value
  const numericTail =
    alias === 'outputThenId' &&
    Array.isArray(blocks) &&
    blocks.length === 3 &&
    extractText(blocks[0]).startsWith('Script completed') &&
    /^\d{1,15}$/.test(extractText(blocks[2]).trim())
  const ids = resultHandles(text, alias, numericTail)
  const sessionId = objects.map((item) => toolIdentifiers(item).sessionId).find(Boolean) ?? ids.sessionId
  const cellId = objects.map((item) => toolIdentifiers(item).cellId).find(Boolean) ?? ids.cellId
  const explicitStatus = objects.map((item) => asString(item.status)?.toLowerCase()).find(Boolean)
  const running =
    Boolean(sessionId || cellId || /process running|script running/i.test(text)) && exitCode === undefined
  let status: EventStatus = 'unknown'
  if (explicitError === true || success === false) status = 'failed'
  else if (exitCode !== undefined) status = exitCode === 0 ? 'completed' : 'failed'
  else if (explicitStatus === 'failed' || explicitStatus === 'error') status = 'failed'
  else if (explicitStatus === 'interrupted' || explicitStatus === 'cancelled') status = 'interrupted'
  else if (explicitStatus === 'running' || explicitStatus === 'pending' || running) status = 'running'
  else if (explicitStatus === 'completed' || explicitStatus === 'success' || success === true)
    status = 'completed'
  else if (/^(?:error|failed)\b|\n(?:error|failed):/i.test(text)) status = 'failed'
  else if (/\b(?:script completed|completed successfully)\b/i.test(text)) status = 'completed'
  return { output: text, exitCode, sessionId, cellId, sessions: ids.sessions, status }
}
