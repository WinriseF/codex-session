// Convert compact Rust graph indices back to SDK objects. Source bodies,
// command arguments and output previews never cross the graph ABI.
import { buildTrajectory } from './trajectory.js'
import { decodeExecSource } from './projection.js'
import type { ExecDecodeResult } from '../exec.js'
import { eventStatus } from './activity-analysis.js'
import { FileEvidenceCollector } from './file-evidence.js'
import type { TimelineAnalysis } from '../timeline.js'
import { adapt } from './adapt.js'
import type { bind } from '../wasm.js'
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
  segments: { start: number | null; assistant: number; reasoning: number; share: number | null }[]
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

export function parseCodexSession(
  source: Omit<SessionSource, 'recordCount'>,
  rows: RecordEnvelope[],
  analysis: TimelineAnalysis,
  memo: Map<number, ExecDecodeResult>,
  engine: ReturnType<typeof bind>,
  inferred: Map<number, string>
): SessionParseResult {
  const { meta, tokenUsage, performance, warnings } = adapt(analysis, rows)
  // The private detail path owns this analysis. The public result contains
  // the adapted turns and requests, so release their source arrays promptly.
  analysis.turns.length = 0
  const diagnostics: ParseDiagnostic[] = []
  let reportedPartial = false
  const files = new FileEvidenceCollector()
  const decoded = new Map<string, ExecDecodeResult>()
  const facts: unknown[] = []
  const task = engine.audit
  const descriptions = new Map<number, Descriptor>()
  const results = new Map<number, ReturnType<typeof parseToolResult>>()
  const ids = new Map<string, number>()
  function intern(s?: string) {
    if (!s) return undefined
    const id = ids.get(s) ?? ids.size + 1
    ids.set(s, id)
    return id
  }
  function handle(h: { sessionId?: string; cellId?: string; sessions?: string[] }) {
    return { session: intern(h.sessionId), cell: intern(h.cellId), sessions: h.sessions?.map(intern) }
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
  const markers: [number, number | undefined, string][] = []
  const turns: (string | undefined)[] = []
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
  for (const { record, sourceRef, sequence: seq, parseError, toolDurationMs } of rows) {
    if (facts.length + markers.length >= 1024) {
      task({ toolPage: [facts, markers] })
      facts.length = markers.length = 0
    }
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
        if (timestamp !== undefined) markers.push([seq, intern(turnId), 'start'])
      }
      continue
    }
    if (record.type === 'response_item') {
      if (type === 'message') {
        if (p.role === 'user' && timestamp !== undefined) markers.push([seq, intern(turnId), 'user'])
        if (p.role === 'assistant') markers.push([seq, intern(turnId), 'assistant'])
      } else if (type === 'reasoning') markers.push([seq, intern(turnId), 'reasoning'])
      else if (isResponseToolCallType(type) || type === 'tool_search_call') {
        const id = toolCallId(p, seq),
          name = type === 'tool_search_call' ? 'tool_search' : (asString(p.name) ?? type)
        const input = toolCallInput(p, type)
        const d = describe(name, id, input)
        if (type === 'custom_tool_call' && name.toLowerCase() === 'exec' && typeof input === 'string') {
          const batch = memo.get(seq) ?? decodeExecSource(input, id)
          memo.delete(seq)
          decoded.set(id, batch)
          if (batch.partial && !reportedPartial) {
            reportedPartial = true
            diagnostic(
              seq,
              'EXEC_PARTIAL_INPUT',
              `有 ${analysis.partialExecs} 条 exec 使用了含动态参数的辅助函数，仅保留可确认的工具和参数。`
            )
          }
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
          duration: toolDurationMs,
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
      if ((asString(p.started_at) ?? timestamp) !== undefined) markers.push([seq, intern(turnId), 'start'])
    } else if (type === 'user_message' && timestamp !== undefined) markers.push([seq, intern(turnId), 'user'])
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
        duration: toolDurationMs
      })
    }
    const sample = tokenUsage.samples[turns.length]
    if (sample?.sequence !== seq) continue
    const key = sample.turnId ?? turnId
    turns.push(key)
    facts.push({
      kind: 'request',
      seq,
      turn: intern(key),
      usage: [sample.output, sample.reasoningOutput, sample.timestamp !== undefined]
    })
  }
  memo.clear()
  const graph = task<Graph>({ tools: [facts, markers] })
  facts.length = markers.length = 0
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
  const requests = turns.map((turnId, i): RequestActivity => {
    const sample = tokenUsage.samples[i]
    const step = analysis.requests[i]
    const { start, reasoning, assistant, share } = graph.segments[i]
    const opener = start === null ? undefined : rows[start - 1].record
    const startedAt =
      opener?.type === 'event_msg'
        ? (asString(recordPayload(opener).started_at) ?? opener.timestamp)
        : opener?.timestamp
    return {
      id: 'request-' + sample.id,
      tokenSampleId: sample.id,
      sequence: sample.sequence,
      timestamp: sample.timestamp,
      startedAt,
      turnId,
      cwd: sample.cwd,
      model: sample.model,
      totalTokens: sample.total,
      outputTokens: sample.output,
      reasoningOutputTokens: sample.reasoningOutput,
      visibleOutputTokens: analysis.summary.tokenUsage.steps[i].usage.visibleOutput,
      reasoningShareOfOutput: share ?? undefined,
      ...step,
      spanMs: step.spanMs ?? undefined,
      reasoningItemCount: reasoning,
      assistantMessageCount: assistant,
      toolCallIds: graph.requests[i].map((n) => tools[n].id),
      sourceRef: sample.sourceRef
    }
  })
  analysis.requests.length = analysis.summary.tokenUsage.steps.length = 0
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
  // Release intermediate associations before allocating the trajectory.
  descriptions.clear()
  results.clear()
  graph.tools.length = graph.requests.length = graph.processes.length = graph.segments.length = 0
  return {
    source: { ...source, recordCount: rows.length },
    meta,
    tokenUsage,
    performance,
    activity,
    processes,
    trajectory: buildTrajectory(rows, activity, decoded, engine.trajectoryPage, tokenUsage.samples, inferred),
    fileAudit: files.result(),
    diagnostics: diagnostics.concat(warnings)
  }
}
