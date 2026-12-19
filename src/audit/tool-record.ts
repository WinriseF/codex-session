import { asString, parseJsonObject } from './record-utils.js'
const RESPONSE_TOOL_CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call'])
const RESPONSE_TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'local_shell_call_output'
])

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
