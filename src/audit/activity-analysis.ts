// Adapted from the MIT reference. See vendor/README.md.
import { decodeExecSource, type ExecDecodeResult } from '../exec.js'
import {
  asBoolean,
  asNumber,
  asObject,
  asString,
  recordPayload,
  type RecordEnvelope
} from './record-utils.js'
import {
  appendSourceRef,
  ContinuationIndex,
  isCommandTool,
  isContinuationTool,
  isResponseToolCallType,
  isResponseToolOutputType,
  parseToolResult,
  toolCallId,
  toolCallInput,
  toolLeafName,
  toolResultValue
} from './tool-record.js'
import type {
  EventStatus,
  MetricSource,
  RequestActivity,
  SessionActivity,
  SessionActivityMetrics,
  SessionPerformance,
  SessionTokenUsage,
  ToolActivity,
  ToolActivityCategory,
  ToolCategoryMetrics
} from './types.js'

type MutableTool = ToolActivity & { nestedIds: string[] }
type PendingResult = { envelope: RecordEnvelope; value: unknown }
type SegmentState = { reasoningItems: number; assistantMessages: number; startedAt?: string }
import type { TimelineAnalysis } from '../timeline.js'

function timestampMs(value?: string) {
  if (!value) return
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : undefined
}

function timestampBefore(value: string | undefined, durationMs: number) {
  const end = timestampMs(value)
  return end === undefined ? undefined : new Date(end - durationMs).toISOString()
}

export function normalizeToolName(name: string) {
  return toolLeafName(name)
}

export function toolActivityCategory(name: string, forced?: ToolActivityCategory): ToolActivityCategory {
  if (forced) return forced
  const lower = name.toLowerCase()
  const leaf = normalizeToolName(name)
  if (lower.includes('mcp__') || lower.startsWith('mcp:')) return 'mcp'
  if (['exec_command', 'shell_command', 'local_shell_call', 'write_stdin', 'wait', 'poll'].includes(leaf))
    return 'shell'
  if (
    ['apply_patch', 'read_file', 'write_file', 'edit_file', 'view_image', 'read_mcp_resource'].includes(
      leaf
    ) ||
    /(?:file|patch|image)/.test(leaf)
  )
    return 'file'
  if (lower.includes('web__') || /(?:web|browser|firecrawl|search_query)/.test(leaf)) return 'web'
  if (['update_plan', 'create_goal', 'update_goal', 'get_goal'].includes(leaf)) return 'planning'
  if (['request_user_input'].includes(leaf)) return 'interaction'
  if (/(?:agent|message|followup|interrupt)/.test(leaf)) return 'collaboration'
  return 'other'
}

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

function durationObjectMs(value: unknown) {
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

// The resident Rust engine owns clipping, interval unions and request counts.
// Here we retain individual tool IDs for the detail graph.
function attachIds(requests: RequestActivity[], tools: ToolActivity[]) {
  const pending = new Map<string | undefined, string[]>()
  let i = 0
  for (const req of requests) {
    while (i < tools.length && tools[i].sequence <= req.sequence) {
      const tool = tools[i++]
      if (!tool.logical) continue
      const group = pending.get(tool.turnId)
      if (group) group.push(tool.id)
      else pending.set(tool.turnId, [tool.id])
    }
    req.toolCallIds = pending.get(req.turnId) ?? []
    pending.delete(req.turnId)
  }
}
function activityMetrics(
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

function buildCategoryMetrics(tools: ToolActivity[]): ToolCategoryMetrics[] {
  const categories = new Map<ToolActivityCategory, ToolCategoryMetrics>()
  for (const tool of tools) {
    if (!tool.logical) continue
    const bucket = categories.get(tool.category) ?? {
      category: tool.category,
      callCount: 0,
      completedCount: 0,
      failedCount: 0,
      unknownCount: 0,
      timedCallCount: 0,
      durationMs: 0
    }
    bucket.callCount++
    if (tool.status === 'completed') bucket.completedCount++
    else if (tool.status === 'failed' || tool.status === 'interrupted') bucket.failedCount++
    else bucket.unknownCount++
    if (tool.durationMs !== undefined) {
      bucket.timedCallCount++
      bucket.durationMs += tool.durationMs
    }
    categories.set(tool.category, bucket)
  }
  return [...categories.values()].sort(
    (left, right) => right.callCount - left.callCount || right.durationMs - left.durationMs
  )
}

export function buildSessionActivity(
  envelopes: RecordEnvelope[],
  usage: SessionTokenUsage,
  performance: SessionPerformance,
  analysis: TimelineAnalysis,
  execDecodes: Map<string, ExecDecodeResult>
): SessionActivity {
  const tools: MutableTool[] = []
  const byCallId = new Map<string, MutableTool>()
  const byId = new Map<string, MutableTool>()
  const timedByEndEvent = new Set<string>()
  const pendingResults = new Map<string, PendingResult[]>()
  const sampleBySequence = new Map(usage.samples.map((sample) => [sample.sequence, sample]))
  const segments = new Map<string, SegmentState>()
  const requests: RequestActivity[] = []
  const continuations = new ContinuationIndex<MutableTool>()
  let currentTurnId: string | undefined

  const segmentKey = (turnId?: string) => turnId ?? '__unknown_turn__'
  const getSegment = (turnId = currentTurnId) => {
    const key = segmentKey(turnId)
    let segment = segments.get(key)
    if (!segment) {
      segment = { reasoningItems: 0, assistantMessages: 0 }
      segments.set(key, segment)
    }
    return segment
  }

  const register = (tool: MutableTool) => {
    tools.push(tool)
    byId.set(tool.id, tool)
    if (tool.callId) byCallId.set(tool.callId, tool)
    if (tool.logical && isCommandTool(tool.name)) continuations.add(tool)
    return tool
  }

  const applyTiming = (
    tool: MutableTool,
    endedAt: string | undefined,
    durationMs: number | undefined,
    durationSource: MetricSource
  ) => {
    if (durationMs === undefined && tool.durationSource === 'recorded') return
    tool.endedAt = endedAt ?? tool.endedAt
    if (durationMs !== undefined) {
      tool.durationMs = durationMs
      tool.durationSource = durationSource
      tool.startedAt = timestampBefore(tool.endedAt, durationMs) ?? tool.startedAt
      return
    }
    const start = timestampMs(tool.startedAt)
    const end = timestampMs(tool.endedAt)
    if (start !== undefined && end !== undefined && end >= start) {
      tool.durationMs = end - start
      tool.durationSource = 'correlated'
    }
  }

  const applyContinuationResult = (
    tool: MutableTool,
    result: ReturnType<typeof parseToolResult>,
    envelope: RecordEnvelope
  ) => {
    tool.status = result.status
    appendSourceRef(tool.sourceRefs, envelope.sourceRef)
    tool.endedAt = envelope.record?.timestamp ?? tool.endedAt
    const start = timestampMs(tool.startedAt)
    const end = timestampMs(tool.endedAt)
    if (start !== undefined && end !== undefined && end >= start) {
      tool.durationMs = end - start
      tool.durationSource = 'correlated'
    }
    continuations.remember(tool, result)
  }

  const applyResult = (tool: MutableTool, result: PendingResult) => {
    const parsed = parseToolResult(result.value)
    tool.status = parsed.status
    appendSourceRef(tool.sourceRefs, result.envelope.sourceRef)
    if (!timedByEndEvent.has(tool.id))
      applyTiming(
        tool,
        result.envelope.record?.timestamp,
        recordedDurationMs(result.value, parsed.output),
        'recorded'
      )
    let executionTool = tool
    if (tool.nestedIds.length === 1) {
      const nested = byId.get(tool.nestedIds[0])
      if (nested) {
        nested.status = tool.status
        appendSourceRef(nested.sourceRefs, result.envelope.sourceRef)
        applyTiming(nested, tool.endedAt, tool.durationMs, tool.durationSource ?? 'correlated')
        executionTool = nested
      }
    } else if (tool.nestedIds.length > 1) {
      for (const nestedId of tool.nestedIds) {
        const nested = byId.get(nestedId)
        if (!nested) continue
        nested.status = 'unknown'
        appendSourceRef(nested.sourceRefs, result.envelope.sourceRef)
        nested.endedAt = tool.endedAt
      }
    }
    if (executionTool.logical && isCommandTool(executionTool.name))
      continuations.remember(executionTool, parsed)
    const continuationTarget = executionTool.continuationTargetId
      ? byId.get(executionTool.continuationTargetId)
      : undefined
    if (continuationTarget) applyContinuationResult(continuationTarget, parsed, result.envelope)
  }

  const flushPending = (callId: string) => {
    const tool = byCallId.get(callId)
    if (!tool) return
    for (const result of pendingResults.get(callId) ?? []) applyResult(tool, result)
    pendingResults.delete(callId)
  }

  const registerCall = (envelope: RecordEnvelope, payload: Record<string, unknown>, itemType: string) => {
    const callId = toolCallId(payload, envelope.sequence)
    const name = asString(payload.name) ?? itemType
    const input = toolCallInput(payload, itemType)
    const continuation = isContinuationTool(name)
    const continuationTarget = continuation ? continuations.resolve(input, currentTurnId) : undefined
    const outer = register({
      id: `tool-${callId}`,
      executionId: continuationTarget?.executionId ?? callId,
      sequence: envelope.sequence,
      callId,
      continuationTargetId: continuationTarget?.id,
      turnId: currentTurnId,
      name,
      normalizedName: normalizeToolName(name),
      category: toolActivityCategory(name),
      origin: 'direct',
      logical: !continuation,
      status: 'pending',
      startedAt: envelope.record?.timestamp,
      sourceRefs: [envelope.sourceRef],
      nestedIds: []
    })

    if (itemType === 'custom_tool_call' && name.toLowerCase() === 'exec' && typeof input === 'string') {
      const decoded = execDecodes?.get(callId) ?? decodeExecSource(input, callId)
      if (decoded.calls.length) {
        outer.logical = false
        for (const decodedCall of decoded.calls) {
          const nestedInput = decodedCall.input ?? decodedCall.inputSource
          const nestedContinuationTarget = isContinuationTool(decodedCall.name)
            ? continuations.resolve(nestedInput, currentTurnId)
            : undefined
          const nested = register({
            id: `tool-${decodedCall.id}`,
            executionId: nestedContinuationTarget?.executionId ?? callId,
            sequence: envelope.sequence + (decodedCall.ordinal + 1) / 1000,
            callId: decodedCall.id,
            parentCallId: callId,
            continuationTargetId: nestedContinuationTarget?.id,
            turnId: currentTurnId,
            name: decodedCall.name,
            normalizedName: normalizeToolName(decodedCall.name),
            category: toolActivityCategory(decodedCall.name),
            origin: 'exec-nested',
            logical: !isContinuationTool(decodedCall.name),
            status: 'pending',
            startedAt: envelope.record?.timestamp,
            sourceRefs: [envelope.sourceRef],
            nestedIds: []
          })
          outer.nestedIds.push(nested.id)
          flushPending(decodedCall.id)
          if (decoded.calls.length === 1 && nestedContinuationTarget) {
            outer.executionId = nestedContinuationTarget.executionId
            outer.continuationTargetId = nestedContinuationTarget.id
          }
        }
      }
    }
    flushPending(callId)
  }

  const registerResult = (envelope: RecordEnvelope, payload: Record<string, unknown>) => {
    const callId = toolCallId(payload, envelope.sequence)
    const result = { envelope, value: toolResultValue(payload) }
    const tool = byCallId.get(callId)
    if (tool) applyResult(tool, result)
    else pendingResults.set(callId, [...(pendingResults.get(callId) ?? []), result])
  }

  const updateFromEvent = (
    envelope: RecordEnvelope,
    payload: Record<string, unknown>,
    name: string,
    category: ToolActivityCategory,
    durationMs?: number
  ) => {
    const callId = asString(payload.call_id)
    let tool = callId ? byCallId.get(callId) : undefined
    if (!tool && category === 'web')
      tool = tools.findLast(
        (item) =>
          item.turnId === (asString(payload.turn_id) ?? currentTurnId) &&
          (!callId || !item.callId) &&
          item.category === 'web' &&
          item.durationMs === undefined &&
          (item.status === 'pending' || item.origin === 'direct')
      )
    if (!tool) {
      const id = callId ?? `event-${name}-${envelope.sequence}`
      tool = register({
        id: `tool-${id}`,
        executionId: id,
        sequence: envelope.sequence,
        callId,
        turnId: asString(payload.turn_id) ?? currentTurnId,
        name,
        normalizedName: normalizeToolName(name),
        category,
        origin: 'event',
        logical: true,
        status: eventStatus(payload),
        endedAt: envelope.record?.timestamp,
        sourceRefs: [envelope.sourceRef],
        nestedIds: []
      })
    } else {
      tool.status = eventStatus(payload)
      appendSourceRef(tool.sourceRefs, envelope.sourceRef)
    }
    if (durationMs !== undefined) timedByEndEvent.add(tool.id)
    applyTiming(
      tool,
      envelope.record?.timestamp,
      durationMs,
      durationMs === undefined ? 'correlated' : 'recorded'
    )
    if (tool.nestedIds.length === 1) {
      const nested = byId.get(tool.nestedIds[0])
      if (nested) {
        nested.status = tool.status
        appendSourceRef(nested.sourceRefs, envelope.sourceRef)
        applyTiming(nested, tool.endedAt, tool.durationMs, tool.durationSource ?? 'correlated')
      }
    }
  }

  for (const envelope of envelopes) {
    const record = envelope.record
    if (!record) continue
    const payload = recordPayload(record)
    const itemType = asString(payload.type)

    if (record.type === 'turn_context') {
      currentTurnId = asString(payload.turn_id) ?? currentTurnId
      const segment = getSegment()
      segment.startedAt ??= record.timestamp
      continue
    }

    if (record.type === 'response_item') {
      if (itemType === 'message') {
        const role = asString(payload.role)
        if (role === 'user') getSegment().startedAt = record.timestamp ?? getSegment().startedAt
        else if (role === 'assistant') getSegment().assistantMessages++
      } else if (itemType === 'reasoning') getSegment().reasoningItems++

      if (isResponseToolCallType(itemType)) registerCall(envelope, payload, itemType)
      else if (isResponseToolOutputType(itemType)) registerResult(envelope, payload)
      else if (itemType === 'tool_search_call') {
        registerCall(envelope, { ...payload, name: 'tool_search' }, itemType)
      } else if (itemType === 'tool_search_output') registerResult(envelope, payload)
      else if (itemType === 'web_search_call') {
        register({
          id: `tool-web-search-${envelope.sequence}`,
          executionId: `web-search-${envelope.sequence}`,
          sequence: envelope.sequence,
          turnId: currentTurnId,
          name: 'web_search',
          normalizedName: 'web_search',
          category: 'web',
          origin: 'direct',
          logical: true,
          status: parseToolResult(payload).status,
          endedAt: record.timestamp,
          sourceRefs: [envelope.sourceRef],
          nestedIds: []
        })
      }
      continue
    }

    if (record.type !== 'event_msg' && record.type !== 'token_usage_record') continue
    if (itemType === 'task_started') {
      currentTurnId = asString(payload.turn_id) ?? currentTurnId
      getSegment().startedAt ??= asString(payload.started_at) ?? record.timestamp
    } else if (itemType === 'user_message')
      getSegment().startedAt = record.timestamp ?? getSegment().startedAt
    else if (itemType === 'exec_command_end')
      updateFromEvent(envelope, payload, 'exec_command', 'shell', durationObjectMs(payload.duration))
    else if (itemType === 'mcp_tool_call_end') {
      const invocation = asObject(payload.invocation)
      const name =
        [asString(invocation?.server), asString(invocation?.tool)].filter(Boolean).join('/') || 'mcp_tool'
      updateFromEvent(envelope, payload, name, 'mcp', durationObjectMs(payload.duration))
    } else if (itemType === 'web_search_end') updateFromEvent(envelope, payload, 'web_search', 'web')
    else if (itemType === 'patch_apply_end') updateFromEvent(envelope, payload, 'apply_patch', 'file')

    const sample = sampleBySequence.get(envelope.sequence)
    if (!sample) continue
    const key = segmentKey(sample.turnId ?? currentTurnId)
    const segment = segments.get(key) ?? { reasoningItems: 0, assistantMessages: 0 }
    const outputTokens = sample.output
    const reasoningOutputTokens = sample.reasoningOutput
    requests.push({
      id: `request-${sample.id}`,
      tokenSampleId: sample.id,
      sequence: sample.sequence,
      timestamp: sample.timestamp,
      startedAt: segment.startedAt,
      turnId: sample.turnId ?? currentTurnId,
      cwd: sample.cwd,
      model: sample.model,
      totalTokens: sample.total,
      outputTokens,
      reasoningOutputTokens,
      visibleOutputTokens: Math.max(outputTokens - reasoningOutputTokens, 0),
      reasoningShareOfOutput: outputTokens ? reasoningOutputTokens / outputTokens : undefined,
      ...analysis.requests[requests.length],
      spanMs: analysis.requests[requests.length].spanMs ?? undefined,
      reasoningItemCount: segment.reasoningItems,
      assistantMessageCount: segment.assistantMessages,
      toolCallIds: [],

      sourceRef: sample.sourceRef
    })
    segments.set(key, { reasoningItems: 0, assistantMessages: 0, startedAt: sample.timestamp })
  }

  for (const tool of tools)
    if (tool.status === 'pending' || tool.status === 'running') tool.status = 'unknown'
  attachIds(requests, tools)

  return {
    requests,
    tools: tools.map(({ nestedIds: _, ...tool }) => tool),
    categories: buildCategoryMetrics(tools),
    metrics: activityMetrics(requests, tools, performance, analysis)
  }
}
