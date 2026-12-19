import { parseJsonObject } from './record-utils.js'
export function toolCallInput(payload: Record<string, unknown>, itemType: string) {
  if (itemType === 'local_shell_call') return payload.action ?? payload
  const raw = payload.arguments ?? payload.input ?? payload.params
  return parseJsonObject(raw) ?? raw
}
