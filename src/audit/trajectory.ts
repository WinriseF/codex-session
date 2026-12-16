// Adapted from the MIT reference. See vendor/README.md.
import { auditTask } from './core.js'
import type { ExecDecodeResult } from '../exec.js'
import {
  asObject,
  asString,
  extractText,
  messageAttachmentCount,
  recordPayload,
  type CodexRecord,
  type RecordEnvelope
} from './record-utils.js'
import { toolCallInput } from './tool-record.js'
import type { RequestActivity, SessionActivity, TraceEvent, TraceKind } from './types.js'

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

type Node = {
  seq: number
  turn: number
  id: number | null
  pair: number | null
  tool: number | null
  step: number | null
}

function planTrace(rows: RecordEnvelope[], { tools, requests }: SessionActivity) {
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
  const plan = []
  let step = 0,
    tool = 0
  for (const { record, sequence: seq } of rows) {
    if (!record) continue
    const p = recordPayload(record),
      type = p.type,
      event = record.type === 'event_msg'
    const message = record.type === 'response_item' && type === 'message'
    const mirror = event && (type === 'user_message' || type === 'agent_message')
    const role = mirror ? (type === 'user_message' ? 'user' : 'assistant') : asString(p.role)
    let kind = 'other',
      key: number | undefined
    if (record.type === 'turn_context') kind = 'context'
    else if (record.type === 'compacted') kind = 'compact'
    else if (event && type === 'task_started') kind = 'start'
    else if (event && type === 'task_complete') kind = 'end'
    else if (event && type === 'turn_aborted') kind = 'abort'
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
    plan.push({
      seq,
      kind,
      id: intern(asString(p.turn_id)),
      key,
      mirror: mirror || undefined,
      tools: tool === first ? undefined : [first, tool - first],
      step: request ? [step++, intern(request.turnId)] : undefined
    })
  }
  return { nodes: auditTask()<Node[]>({ trajectory: plan }), names }
}

export function buildTrajectory(
  rows: RecordEnvelope[],
  activity: SessionActivity,
  decoded: Map<string, ExecDecodeResult>
) {
  const { nodes, names } = planTrace(rows, activity)
  const events: TraceEvent[] = []
  const eventIds = new Map<string, string>()
  const nestedInputs = new Map<string, unknown>()
  for (const batch of decoded.values())
    for (const call of batch.calls) nestedInputs.set(call.id, call.input ?? call.inputSource)
  for (const node of nodes) {
    const { record, sourceRef } = rows[node.seq - 1]
    const p = recordPayload(record!),
      type = asString(p.type) ?? ''
    const step = node.step === null ? undefined : activity.requests[node.step]
    const event: TraceEvent = {
      id: 'line-' + sourceRef.line,
      kind: 'model',
      turn: node.turn,
      turnId: node.id === null ? undefined : names[node.id],
      timestamp: record!.timestamp,
      preview: '',
      refs: [sourceRef]
    }
    if (node.tool !== null) {
      const tool = activity.tools[node.tool]
      const parent =
        tool.continuationTargetId ?? (tool.parentCallId ? 'tool-' + tool.parentCallId : undefined)
      const input =
        tool.parentCallId && tool.callId
          ? nestedInputs.get(tool.callId)
          : (toolCallInput(p, type) ?? p.action)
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
    } else if (step && step.sequence === node.seq) {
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
      if (node.pair !== null) {
        const pair = rows[node.pair - 1]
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
