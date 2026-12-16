// Convert compact Rust graph indices back to SDK objects. Source bodies,
// command arguments and output previews never cross the graph ABI.
import { buildTrajectory } from './trajectory.js'
import { decodeExecSource, type ExecDecodeResult } from '../exec.js'
import { durationObjectMs, eventStatus } from './activity-analysis.js'
import { FileEvidenceCollector } from './file-evidence.js'
import type { TimelineAnalysis } from '../timeline.js'
import { adapt } from './adapt.js'
import { auditTask } from './core.js'
import type { PatchAnalyzer } from './patch-analysis.js'
import { commandInput, renderProcess, type Command, type ProcessLink } from './process-tracker.js'
import { asBoolean, asObject, asString, recordPayload, type RecordEnvelope } from './record-utils.js'
import {
  isCommandTool,
  isResponseToolCallType,
  isResponseToolOutputType,
  parseToolResult,
  toolCallId,
  toolCallInput,
  toolLeafName,
  toolIdentifiers
} from './tool-record.js'
import type {
  EventStatus,
  ParseDiagnostic,
  SessionParseResult,
  SessionSource,
  RequestActivity,
  ToolActivity,
  ToolCategoryMetrics
} from './types.js'

interface Link {
  seq: number
  child: number | null
  target: number | null
  logical: boolean
  category: ToolActivity['category']
  refs: number[]
  status: EventStatus
  start: number | null
  end: number | null
  duration: number | null
  recorded: boolean
}
interface Graph {
  tools: Link[]
  processes: ProcessLink[]
  requests: number[][]
  categories: ToolCategoryMetrics[]
  diagnostics: [number, string, number][]
  reads: [number, EventStatus][]
}
interface Descriptor {
  name: string
  callId?: string
  parentCallId?: string
  turnId?: string
  cwd?: string
  input?: unknown
  command?: Command
  children?: Descriptor[]
  origin: ToolActivity['origin']
}
type Segment = { startedAt?: string; assistantMessages: number; reasoningItems: number }

export function parseCodexSession(
  source: Omit<SessionSource, 'recordCount'>,
  rows: RecordEnvelope[],
  analysis: TimelineAnalysis,
  patch: PatchAnalyzer,
  memo: Map<string, { source: string; batch: ExecDecodeResult }>
): SessionParseResult {
  const { meta, tokenUsage, performance, warnings } = adapt(analysis, rows)
  const diagnostics: ParseDiagnostic[] = []
  const files = new FileEvidenceCollector(patch)
  const decoded = new Map<string, ExecDecodeResult>()
  const facts: unknown[] = []
  const descriptions = new Map<number, Descriptor>()
  const results = new Map<number, ReturnType<typeof parseToolResult>>()
  const ids = new Map<string, number>()
  function intern(s?: string) {
    if (!s) return undefined
    const id = ids.get(s) ?? ids.size + 1
    ids.set(s, id)
    return id
  }
  function handle(h: { sessionId?: string; cellId?: string }) {
    return { session: intern(h.sessionId), cell: intern(h.cellId) }
  }
  function wire(d: Descriptor) {
    return {
      id: intern(d.callId),
      name: d.name,
      process: !!d.command?.command,
      handle: handle(toolIdentifiers(d.input))
    }
  }
  function diagnostic(n: number, code: string, message: string, processId?: string) {
    diagnostics.push({
      id: 'diagnostic-' + code + '-' + n + '-' + diagnostics.length,
      code,
      message,
      processId,
      severity: code.startsWith('TOOL_RESULT_MISSING') ? 'info' : 'warning',
      sourceRef: rows[n - 1].sourceRef
    })
  }
  let cwd: string | undefined, turnId: string | undefined
  const requests: RequestActivity[] = []
  const segments = new Map<string | undefined, Segment>()
  function segment(id = turnId) {
    let s = segments.get(id)
    if (!s) {
      s = { assistantMessages: 0, reasoningItems: 0 }
      segments.set(id, s)
    }
    return s
  }
  function describe(name: string, id: string, input: unknown, parentCallId?: string): Descriptor {
    return {
      name,
      callId: id,
      input,
      turnId,
      cwd,
      parentCallId,
      origin: parentCallId ? 'exec-nested' : 'direct',
      command: isCommandTool(name) ? commandInput(input) : undefined
    }
  }
  for (const { record, sourceRef, sequence: seq, parseError } of rows) {
    if (!record) {
      diagnostic(
        seq,
        'JSONL_LINE_INVALID',
        '第 ' + sourceRef.line + ' 行无法解析：' + (parseError ?? '未知错误')
      )
      continue
    }
    const p = recordPayload(record),
      type = asString(p.type),
      timestamp = record.timestamp
    const at = timestamp ? Date.parse(timestamp) : undefined
    if (record.type === 'session_meta' || record.type === 'turn_context') {
      cwd = asString(p.cwd) ?? cwd
      if (record.type === 'turn_context') {
        turnId = asString(p.turn_id) ?? turnId
        segment().startedAt ??= timestamp
      }
      continue
    }
    if (record.type === 'response_item') {
      if (type === 'message') {
        if (p.role === 'user') segment().startedAt = timestamp ?? segment().startedAt
        if (p.role === 'assistant') segment().assistantMessages++
      } else if (type === 'reasoning') segment().reasoningItems++
      else if (isResponseToolCallType(type) || type === 'tool_search_call') {
        const id = toolCallId(p, seq),
          name = type === 'tool_search_call' ? 'tool_search' : (asString(p.name) ?? type)
        const input = toolCallInput(p, type)
        const d = describe(name, id, input)
        if (type === 'custom_tool_call' && name.toLowerCase() === 'exec' && typeof input === 'string') {
          const cached = memo.get(id)
          const batch = cached?.source === input ? cached.batch : decodeExecSource(input, id)
          memo.delete(id)
          decoded.set(id, batch)
          for (const message of batch.diagnostics) diagnostic(seq, 'EXEC_STATIC_ANALYSIS', message)
          d.children = batch.calls.map((c) => describe(c.name, c.id, c.input ?? c.inputSource, id))
        }
        descriptions.set(seq, d)
        facts.push({
          kind: 'call',
          seq,
          turn: intern(turnId),
          at,
          call: wire(d),
          children: d.children?.map(wire),
          synthetic: type === 'tool_search_call'
        })
      } else if (isResponseToolOutputType(type) || type === 'tool_search_output') {
        const parsed = p.parsed as ReturnType<typeof parseToolResult>
        results.set(seq, parsed)
        facts.push({
          kind: 'result',
          seq,
          at,
          call: { id: intern(toolCallId(p, seq)), handle: handle(parsed) },
          status: parsed.status,
          duration: p.duration,
          synthetic: type === 'tool_search_output'
        })
      } else if (type === 'web_search_call') {
        descriptions.set(seq, { name: 'web_search', turnId, origin: 'direct' })
        facts.push({
          kind: 'web',
          seq,
          turn: intern(turnId),
          at,
          call: { name: 'web_search' },
          status: parseToolResult(p).status
        })
      }
      continue
    }
    if (record.type !== 'event_msg' && record.type !== 'token_usage_record') continue
    if (type === 'task_started') {
      turnId = asString(p.turn_id) ?? turnId
      segment().startedAt ??= asString(p.started_at) ?? timestamp
    } else if (type === 'user_message') segment().startedAt = timestamp ?? segment().startedAt
    else if (type === 'turn_aborted') facts.push({ kind: 'abort', seq })
    else if (
      type === 'exec_command_end' ||
      type === 'web_search_end' ||
      type === 'patch_apply_end' ||
      type === 'mcp_tool_call_end'
    ) {
      const callId = asString(p.call_id),
        turn = asString(p.turn_id) ?? turnId
      const inv = asObject(p.invocation)
      const name =
        type === 'exec_command_end'
          ? 'exec_command'
          : type === 'web_search_end'
            ? 'web_search'
            : type === 'patch_apply_end'
              ? 'apply_patch'
              : [asString(inv?.server), asString(inv?.tool)].filter(Boolean).join('/') || 'mcp_tool'
      if (type === 'patch_apply_end')
        files.addPatchApplyEnd(p.changes, asBoolean(p.success) === true, {
          sequence: seq,
          timestamp,
          callId,
          cwd,
          sourceRefs: [sourceRef]
        })
      descriptions.set(seq, { name, callId, turnId: turn, origin: 'event' })
      facts.push({
        kind: 'end',
        seq,
        at,
        turn: intern(turn),
        call: { id: intern(callId), name },
        status: eventStatus(p),
        duration:
          type === 'mcp_tool_call_end' || type === 'exec_command_end'
            ? durationObjectMs(p.duration)
            : undefined
      })
    }
    const sample = tokenUsage.samples[requests.length]
    if (sample?.sequence !== seq) continue
    const key = sample.turnId ?? turnId,
      s = segment(key),
      step = analysis.requests[requests.length]
    requests.push({
      id: 'request-' + sample.id,
      tokenSampleId: sample.id,
      sequence: seq,
      timestamp: sample.timestamp,
      startedAt: s.startedAt,
      turnId: key,
      cwd: sample.cwd,
      model: sample.model,
      totalTokens: sample.total,
      outputTokens: sample.output,
      reasoningOutputTokens: sample.reasoningOutput,
      visibleOutputTokens: Math.max(0, sample.output - sample.reasoningOutput),
      reasoningShareOfOutput: sample.output ? sample.reasoningOutput / sample.output : undefined,
      ...step,
      spanMs: step.spanMs ?? undefined,
      reasoningItemCount: s.reasoningItems,
      assistantMessageCount: s.assistantMessages,
      toolCallIds: [],
      sourceRef
    })
    facts.push({ kind: 'request', seq, turn: intern(key) })
    segments.set(key, { reasoningItems: 0, assistantMessages: 0, startedAt: sample.timestamp })
  }
  memo.clear()
  const graph = auditTask()<Graph>({ tools: facts })
  facts.length = 0
  ids.clear()
  const descriptor = (t: Link) => {
    const d = descriptions.get(t.seq)!
    return t.child === null ? d : d.children![t.child]
  }
  const tools: ToolActivity[] = []
  for (const t of graph.tools) {
    const d = descriptor(t)
    const key = d.callId ?? (d.origin === 'event' ? 'event-' + d.name + '-' + t.seq : 'web-search-' + t.seq)
    const target = t.target === null ? undefined : tools[t.target]
    const sequence = t.seq + (t.child === null ? 0 : (t.child + 1) / 1000)
    tools.push({
      id: 'tool-' + key,
      callId: d.callId,
      executionId: target?.executionId ?? d.parentCallId ?? key,
      turnId: d.turnId,
      sequence,
      name: d.name,
      normalizedName: toolLeafName(d.name),
      origin: d.origin,
      category: t.category,
      parentCallId: d.parentCallId,
      continuationTargetId: target?.id,
      logical: t.logical,
      status: t.status,
      sourceRefs: t.refs.map((n) => rows[n - 1].sourceRef),
      startedAt:
        t.start !== null
          ? new Date(t.start).toISOString()
          : d.origin !== 'event' && d.callId !== undefined
            ? rows[t.seq - 1].record?.timestamp
            : undefined,
      endedAt: t.end === null ? undefined : rows[t.end - 1].record?.timestamp,
      durationMs: t.duration ?? undefined,
      durationSource: t.duration === null ? undefined : t.recorded ? 'recorded' : 'correlated'
    })
  }
  for (const [i, status] of graph.reads) {
    const d = descriptor(graph.tools[i])
    const tool = tools[i]
    files.addToolCall(d.name, d.input, {
      sequence: tool.sequence,
      timestamp: rows[graph.tools[i].seq - 1].record?.timestamp,
      callId: d.callId,
      cwd: d.cwd,
      sourceRefs: tool.sourceRefs
    })
    files.applyCallStatus(d.callId!, status)
  }
  for (const [seq, code, i] of graph.diagnostics) {
    const t = code === 'TOOL_RESULT_MISSING_SUMMARY' || code === 'TOOL_CALL_MISSING' ? undefined : tools[i]
    const id = t?.callId ?? toolCallId(recordPayload(rows[seq - 1].record!), seq)
    const message =
      code === 'TOOL_RESULT_MISSING_SUMMARY'
        ? '另有 ' + i + ' 个调用缺少可关联结果'
        : code === 'TOOL_CALL_MISSING'
          ? '结果 ' + id + ' 没有可关联的调用'
          : code === 'DUPLICATE_TOOL_CALL'
            ? '调用 ID ' + id + ' 被重复使用'
            : code === 'DUPLICATE_TOOL_RESULT'
              ? '调用 ' + id + ' 出现多个结果'
              : '调用 ' + id + ' 没有可关联的结果'
    diagnostic(
      seq,
      code,
      message,
      t && isCommandTool(t.name) && code !== 'DUPLICATE_TOOL_CALL' ? 'process-' + id : undefined
    )
  }
  for (const [i, request] of requests.entries())
    request.toolCallIds = graph.requests[i].map((n) => tools[n].id)
  const activity = {
    requests,
    tools,
    categories: graph.categories,
    metrics: {
      ...analysis.activity,
      reasoningShareOfOutput: analysis.activity.reasoningShareOfOutput ?? undefined,
      toolRequestRate: analysis.activity.toolRequestRate ?? undefined,
      toolTimeCoverage: analysis.activity.toolTimeCoverage ?? undefined,
      toolTimeShare: analysis.activity.toolTimeShare ?? undefined
    }
  }
  const processes = graph.processes.map((link) => {
    const d = descriptor(graph.tools[link.tool])
    return renderProcess(link, tools, rows, results, d.command!, d.cwd)
  })
  return {
    source: { ...source, recordCount: rows.length },
    meta,
    tokenUsage,
    performance,
    activity,
    processes,
    trajectory: buildTrajectory(rows, activity, decoded),
    fileAudit: files.result(),
    diagnostics: diagnostics.concat(warnings)
  }
}
