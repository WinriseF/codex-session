import { asNumber, asBoolean, asObject } from './record-utils.js'
import { parseToolResult } from './tool-record.js'
import type {
  EventStatus,
  RequestActivity,
  SessionActivityMetrics,
  SessionPerformance,
  ToolActivity
} from './types.js'
import type { TimelineAnalysis } from '../timeline.js'

function explicitDurationMs(value: unknown, depth = 0): number | undefined {
  if (depth > 5 || value == null) return
  if (Array.isArray(value)) {
    for (const item of value) {
      const duration = explicitDurationMs(item, depth + 1)
      if (duration !== undefined) return duration
    }
    return
  }
  const object = asObject(value)
  if (!object) return
  const seconds = asNumber(object.wall_time_seconds) ?? asNumber(object.wallTimeSeconds)
  if (seconds !== undefined && seconds >= 0) return seconds * 1000
  for (const child of Object.values(object)) {
    const duration = explicitDurationMs(child, depth + 1)
    if (duration !== undefined) return duration
  }
  return
}

export function recordedDurationMs(value: unknown, text: string) {
  const explicit = explicitDurationMs(value)
  if (explicit !== undefined) return explicit
  const seconds = Number(
    text.match(/(?:^|\n)Wall time\s*:?\s+([0-9]+(?:\.[0-9]+)?)\s+seconds?\b/i)?.[1] ?? Number.NaN
  )
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined
}

export function durationObjectMs(value: unknown) {
  const object = asObject(value)
  if (!object) return
  const seconds = asNumber(object.secs)
  const nanos = asNumber(object.nanos)
  if (seconds === undefined && nanos === undefined) return
  const duration = (seconds ?? 0) * 1000 + (nanos ?? 0) / 1_000_000
  return duration >= 0 ? duration : undefined
}

export function eventStatus(payload: Record<string, unknown>): EventStatus {
  const exitCode = asNumber(payload.exit_code) ?? asNumber(payload.exitCode)
  if (exitCode !== undefined) return exitCode === 0 ? 'completed' : 'failed'
  const success = asBoolean(payload.success)
  if (success !== undefined) return success ? 'completed' : 'failed'
  return parseToolResult(payload).status
}

export function activityMetrics(
  requests: RequestActivity[],
  tools: ToolActivity[],
  performance: SessionPerformance,
  analysis: TimelineAnalysis
): SessionActivityMetrics {
  const { toolDurationMs, observedToolMs } = analysis
  const observedDurationMs = performance.turns.reduce((n, t) => n + (t.durationMs ?? 0), 0)
  const timedCount = analysis.executions.filter((t) => t.durationMs !== null && t.end !== null).length
  const reasoningOutputTokens = requests.reduce((total, request) => total + request.reasoningOutputTokens, 0)
  const visibleOutputTokens = requests.reduce((total, request) => total + request.visibleOutputTokens, 0)
  const outputTokens = reasoningOutputTokens + visibleOutputTokens
  const logicalTools = tools.filter((tool) => tool.logical)
  const toolRequestCount = requests.filter((request) => request.toolCallCount > 0).length
  const toolExecutionCount = new Set(logicalTools.map((tool) => tool.executionId)).size

  return {
    requestCount: requests.length,
    reasoningOutputTokens,
    visibleOutputTokens,
    reasoningShareOfOutput: outputTokens ? reasoningOutputTokens / outputTokens : undefined,
    toolRequestCount,
    toolRequestRate: requests.length ? toolRequestCount / requests.length : undefined,
    logicalToolCallCount: logicalTools.length,
    toolExecutionCount,
    timedToolExecutionCount: timedCount,
    toolDurationMs,
    toolTimeCoverage: toolExecutionCount ? timedCount / toolExecutionCount : undefined,
    observedDurationMs,
    toolTimeShare: observedDurationMs ? observedToolMs / observedDurationMs : undefined,
    nonToolDurationMs: Math.max(observedDurationMs - observedToolMs, 0)
  }
}
