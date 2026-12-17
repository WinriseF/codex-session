import { asNumber, asBoolean } from './record-utils.js'
import { parseToolResult } from './tool-record.js'
import type { EventStatus } from './types.js'

export function eventStatus(payload: Record<string, unknown>): EventStatus {
  const exitCode = asNumber(payload.exit_code) ?? asNumber(payload.exitCode)
  if (exitCode !== undefined) return exitCode === 0 ? 'completed' : 'failed'
  const success = asBoolean(payload.success)
  if (success !== undefined) return success ? 'completed' : 'failed'
  return parseToolResult(payload).status
}
