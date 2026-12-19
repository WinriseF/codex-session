// Adapted from the MIT reference. See vendor/README.md.
import type { bind } from '../wasm.js'
import type { ExecDecodeResult } from '../exec.js'
import {
  asObject,
  asString,
  extractText,
  messageAttachmentCount,
  recordPayload,
  turnBoundary,
  type CodexRecord,
  type RecordEnvelope
} from './record-utils.js'
import { toolCallInput } from './tool-record.js'
import type { RequestActivity, SessionActivity, TokenUsageSample, TraceEvent, TraceKind } from './types.js'

type Page = ReturnType<typeof bind>['trajectoryPage']

function preview(value: string) {
  return value.slice(0, 360).replace(/\s+/g, ' ').trim()
}

export function hasTraceText(recordType: string, type?: string) {
  return recordType === 'response_item'
    ? type === 'message'
    : recordType === 'event_msg' && (type === 'user_message' || type === 'agent_message' || type === 'error')
}

export function messageText(record: CodexRecord) {
  const p = recordPayload(record)
  return extractText(record.type === 'response_item' ? p.content : p.message)
}

// Retain a bounded projection even for messages with inline images or huge instructions.
export function projectMessage(record: CodexRecord) {
  const p = recordPayload(record)
  const text = messageText(record)
  let fingerprint = 0
  for (let i = 0; i < text.length; i++) fingerprint = Math.imul(fingerprint ^ text.charCodeAt(i), 16777619)
  return {
    type: p.type,
    role: p.role,
    turn_id: asString(p.turn_id),
    preview: preview(text),
    fingerprint: text.length + '-' + fingerprint,
    attachments: messageAttachmentCount(p)
  }
}

function toolPreview(input: unknown) {
  const obj = asObject(input)
  const search = Array.isArray(obj?.search_query) ? asObject(obj.search_query[0])?.q : undefined
  const value =
    search ??
    obj?.cmd ??
    obj?.command ??
    obj?.patch ??
    obj?.file_path ??
    obj?.path ??
    obj?.query ??
    obj?.url ??
    obj?.description ??
    input
  if (typeof value === 'string')
    return preview(value.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m)?.[1] ?? value)
  if (Array.isArray(value)) return preview(value.join(' '))
  return preview(JSON.stringify(value) ?? '')
}

function messageKind(role: string | undefined, text: string): TraceKind {
  if (role === 'assistant') return 'assistant'
  if (role !== 'user') return 'system'
  return /^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>)/.test(text)
    ? 'context'
    : 'user'
}

function stepLabel(step: RequestActivity) {
  return (
    [
      step.model,
      step.toolCallCount ? step.toolCallCount + ' 次工具调用' : '',
      step.reasoningOutputTokens ? '含推理输出' : ''
    ]
      .filter(Boolean)
      .join(' · ') || '模型步骤'
  )
}

// See trajectory_v2 in session-wasm. Flags mark mirrors and response-only steps.
const tags = {
  other: 0,
  start: 1,
  context: 2,
  user: 3,
  assistant: 4,
  message: 5,
  compact: 6,
  error: 7,
  abort: 8,
  end: 9
}
const none = 0xffffffff

function planTrace(
  rows: RecordEnvelope[],
  { tools, requests }: SessionActivity,
  trajectoryPage: Page,
  samples: TokenUsageSample[]
) {
  const keys = new Map<string, number>(),
    turns = new Map<string, number>(),
    names: string[] = []
  function intern(id?: string) {
    if (!id) return undefined
    let i = turns.get(id)
    if (i === undefined) {
      i = names.length
      names.push(id)
      turns.set(id, i)
    }
    return i
  }
  let page = trajectoryPage(),
    pos = 0
  let step = 0,
    tool = 0
  for (const {
    record,
    sequence: seq,
    sourceRef: { line }
  } of rows) {
    if (!record) continue
    const p = recordPayload(record),
      type = p.type,
      event = record.type === 'event_msg'
    const message = record.type === 'response_item' && type === 'message'
    const mirror = event && (type === 'user_message' || type === 'agent_message')
    const role = mirror ? (type === 'user_message' ? 'user' : 'assistant') : asString(p.role)
    let kind: keyof typeof tags = turnBoundary(record.type, type) ?? 'other'
    let key: number | undefined
    if (record.type === 'compacted') kind = 'compact'
    else if (event && type === 'error') kind = 'error'
    else if (message || mirror) {
      kind = role === 'user' || role === 'assistant' ? role : 'message'
      if (!mirror || p.preview || p.attachments) {
        const signature = role + '-' + p.fingerprint + '-' + p.preview
        key = keys.get(signature) ?? keys.size
        keys.set(signature, key)
      }
    }
    const first = tool
    while (tool < tools.length && Math.floor(tools[tool].sequence) === seq) tool++
    const request = requests[step]?.sequence === seq ? requests[step] : undefined
    if (first === tool && !request && kind === 'other') continue
    const sample = request ? samples[step] : undefined
    if (pos + 48 > page.byteLength) {
      page = trajectoryPage(pos)
      pos = 0
    }
    page.setUint32(pos, seq, true)
    page.setUint32(
      pos + 4,
      tags[kind] |
        (mirror ? 128 : 0) |
        (sample?.responseOnly && record.type === 'token_usage_record' ? 256 : 0),
      true
    )
    page.setUint32(pos + 8, intern(asString(p.turn_id)) ?? none, true)
    page.setUint32(pos + 12, key ?? none, true)
    page.setUint32(pos + 16, first, true)
    page.setUint32(pos + 20, tool - first, true)
    page.setUint32(pos + 24, request ? step++ : none, true)
    page.setUint32(pos + 28, intern(request?.turnId) ?? none, true)
    page.setUint32(pos + 32, line, true)
    page.setUint32(pos + 36, Math.floor(line / 2 ** 32), true)
    page.setUint32(pos + 40, intern(sample?.turnId) ?? none, true)
    page.setUint32(pos + 44, intern(kind === 'context' ? asString(p.model) : sample?.model) ?? none, true)
    pos += 48
  }
  return { nodes: trajectoryPage(pos, true), names }
}

export function buildTrajectory(
  rows: RecordEnvelope[],
  activity: SessionActivity,
  decoded: Map<string, ExecDecodeResult>,
  trajectoryPage: Page,
  samples: TokenUsageSample[],
  inferred: Map<number, string>
) {
  const { nodes, names } = planTrace(rows, activity, trajectoryPage, samples)
  const start = 4 + 8 * nodes.getUint32(0, true)
  for (let i = 4; i < start; i += 8)
    inferred.set(nodes.getUint32(i, true), names[nodes.getUint32(i + 4, true)])
  const events: TraceEvent[] = []
  const eventIds = new Map<string, string>()
  const nestedInputs = new Map<string, ExecDecodeResult['calls'][number]>()
  for (const batch of decoded.values()) for (const call of batch.calls) nestedInputs.set(call.id, call)
  for (let i = start; i < nodes.byteLength; i += 24) {
    const seq = nodes.getUint32(i, true),
      turnId = nodes.getUint32(i + 8, true),
      pairSeq = nodes.getUint32(i + 12, true),
      toolIndex = nodes.getUint32(i + 16, true),
      stepIndex = nodes.getUint32(i + 20, true)
    const { record, sourceRef } = rows[seq - 1]
    const p = recordPayload(record!),
      type = asString(p.type) ?? ''
    const step = stepIndex === none ? undefined : activity.requests[stepIndex]
    const event: TraceEvent = {
      id: 'line-' + sourceRef.line,
      kind: 'model',
      turn: nodes.getUint32(i + 4, true),
      turnId: turnId === none ? undefined : names[turnId],
      timestamp: record!.timestamp,
      preview: '',
      refs: [sourceRef]
    }
    if (toolIndex !== none) {
      const tool = activity.tools[toolIndex]
      const parent =
        tool.continuationTargetId ?? (tool.parentCallId ? 'tool-' + tool.parentCallId : undefined)
      const child = tool.parentCallId && tool.callId ? nestedInputs.get(tool.callId) : undefined
      const input = child ? (child.input ?? child.inputSource) : (toolCallInput(p, type) ?? p.action)
      if (child?.fromStore) event.resolvedInput = child.input
      const batch = tool.callId ? decoded.get(tool.callId) : undefined
      const summary = batch?.calls.length
        ? Array.from(new Set(batch.calls.map((c) => c.name))).join(' · ') +
          (batch.calls.length > 1 ? '  /  ' + batch.calls.length + ' 个子调用' : '')
        : toolPreview(input)
      event.kind = parent ? 'subtool' : 'tool'
      event.preview = preview(summary)
      event.id += '-' + tool.id
      event.tool = tool
      event.refs = tool.sourceRefs
      event.parentId = parent ? eventIds.get(parent) : undefined
      eventIds.set(tool.id, event.id)
    } else if (step && step.sequence === seq) {
      event.preview = stepLabel(step)
      event.step = step
    } else if (record!.type === 'turn_context') {
      event.kind = 'context'
      event.preview = [asString(p.model), asString(p.cwd)].filter(Boolean).join('  ·  ') || '运行上下文'
    } else if (record!.type === 'compacted') {
      event.kind = 'compact'
      event.preview = '上下文压缩'
    } else if (type === 'turn_aborted' || type === 'error') {
      event.kind = 'error'
      event.preview = type === 'turn_aborted' ? '回合中断' : asString(p.preview) || '运行错误'
    } else {
      const role =
        type === 'user_message' ? 'user' : type === 'agent_message' ? 'assistant' : asString(p.role)
      const text = asString(p.preview) ?? ''
      let count = Number(p.attachments) || 0
      if (pairSeq !== none) {
        const pair = rows[pairSeq - 1]
        if (record!.type === 'event_msg') {
          event.refs.unshift(pair.sourceRef)
          count = Number(recordPayload(pair.record!).attachments) || count
        } else event.refs.push(pair.sourceRef)
      }
      event.kind = messageKind(role, text)
      event.preview = [text, count ? count + ' 个附件' : ''].filter(Boolean).join(' · ') || '无文本内容'
      if (step) {
        event.step = step
        event.refs.push(step.sourceRef)
      }
    }
    events.push(event)
  }
  return events
}
