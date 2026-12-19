// Adapted from the MIT reference. See vendor/README.md.
import { auditEngine } from './core.js'
import { SessionError, type Input } from '../types.js'
import { limit } from '../wasm.js'
import { decodeExecSource } from './projection.js'
import { visitJsonlFile } from './jsonl-reader.js'
import { asObject, asString, recordPayload, type CodexRecord } from './record-utils.js'
import { toolCallInput } from './tool-record.js'
import { hasTraceText, messageText } from './trajectory.js'
import type { TraceEvent } from './types.js'

function display(value: unknown) {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '')
}

function fields(record: CodexRecord) {
  const p = recordPayload(record)
  const type = asString(p.type) ?? ''
  if (hasTraceText(record.type, type)) return { message: messageText(record) }
  if (record.type === 'turn_context') return { message: display(p) }
  if (
    (record.type === 'response_item' && type.endsWith('_output')) ||
    (record.type === 'event_msg' &&
      ['exec_command_end', 'patch_apply_end', 'web_search_end', 'mcp_tool_call_end'].includes(type))
  ) {
    const value = p.output ?? p.result ?? p
    if (Array.isArray(value))
      return {
        output: value
          .map((item) => {
            const block = asObject(item)
            if (block?.type === 'input_image' || block?.type === 'image') return '[图片]'
            return asString(block?.text) ?? display(item)
          })
          .join('\n')
      }
    return { output: display(value) }
  }
  if (record.type === 'response_item' && type.endsWith('_call'))
    return { input: display(toolCallInput(p, type) ?? p.action) }
  return {}
}

// Search only displayable fields. Exclude reasoning and replacement histories.
async function loadFields(file: Input, signal: AbortSignal | undefined, maxBytes: number, query?: string) {
  const task = auditEngine()
  task.audit({ search: { limit: maxBytes, query } })
  await visitJsonlFile(
    file,
    ({ record, sourceRef }) => {
      if (record)
        for (const value of Object.values(fields(record)))
          if (value !== undefined) task.searchField(sourceRef.line, value)
    },
    undefined,
    signal,
    (row) =>
      row.type === 'turn_context' ||
      hasTraceText(row.type ?? '', row.payloadType ?? undefined) ||
      (row.type === 'response_item' && /_(call|output)$/.test(row.payloadType ?? '')) ||
      (row.type === 'event_msg' && /_end$/.test(row.payloadType ?? ''))
  )
  return task
}
export async function searchTrace(file: Input, query: string, signal?: AbortSignal) {
  const task = await loadFields(file, signal, 512 * 1024 ** 2, query)
  return task.audit<number[]>('finishSearch')
}

export interface TraceIndex {
  search(query: string, page?: { offset?: number; limit?: number }): { total: number; lines: number[] }
  dispose(): void
}

// Keep the File and its provider out of the lifetime of the resident index.
function resident(task: ReturnType<typeof auditEngine> | undefined): TraceIndex {
  return {
    search(query, { offset = 0, limit: count = 100 } = {}) {
      if (!task) throw new SessionError('DISPOSED')
      return task.audit({ find: { query, offset: limit(offset, 0xffffffff), limit: limit(count, 10000) } })
    },
    dispose() {
      task = undefined
    }
  }
}
export async function createTraceIndex(
  file: File,
  options: { signal?: AbortSignal; maxBytes?: number; strategy?: 'linear' | 'trigram' } = {}
): Promise<TraceIndex> {
  const max = limit(options.maxBytes ?? 96 * 1024 ** 2, 512 * 1024 ** 2)
  const task = await loadFields(file, options.signal, max)
  if (options.strategy !== 'linear') task.audit('indexSearch')
  return resident(task)
}

const FIELD_LIMIT = 256 * 1024
function bounded(text: string) {
  return text.length > FIELD_LIMIT ? text.slice(0, FIELD_LIMIT) + '\n… 内容过长，已截断' : text
}

export async function inspectTrace(file: File, event: TraceEvent) {
  let message = '',
    input = event.resolvedInput === undefined ? '' : bounded(display(event.resolvedInput)),
    output = '',
    raw = ''
  const attachments: string[] = []
  for (const ref of event.refs) {
    if (event.kind === 'compact' && ref.byteEnd - ref.byteStart > FIELD_LIMIT) {
      raw = (await file.slice(ref.byteStart, ref.byteStart + FIELD_LIMIT).text()) + '\n… 内容过长，已截断'
      continue
    }
    const text = await file.slice(ref.byteStart, ref.byteEnd).text()
    const record: CodexRecord = JSON.parse(text)
    const value = fields(record)
    const p = recordPayload(record)
    if (record.type === 'response_item' && p.type === 'message' && Array.isArray(p.content)) {
      for (const part of p.content) {
        const block = asObject(part)
        if (!block || !/image|file/.test(String(block.type))) continue
        attachments.push(
          (
            asString(block.filename) ??
            asString(block.name) ??
            (/image/.test(String(block.type)) ? '图片' : '文件')
          ).slice(0, 180)
        )
        if (attachments.length === 100) break
      }
    }
    if (value.message && !message) message = bounded(value.message)
    if (value.input && !input) {
      const parent = event.tool?.parentCallId
      const child = parent
        ? decodeExecSource(value.input, parent).calls.find((call) => call.id === event.tool?.callId)
        : undefined
      input = bounded(child ? display(child.input ?? child.inputSource ?? child.source) : value.input)
    }
    if (value.output && output.length < FIELD_LIMIT)
      output = bounded(output + (output ? '\n\n' : '') + value.output)
    if (raw.length < FIELD_LIMIT)
      raw = bounded(
        raw +
          (raw ? '\n\n' : '') +
          'L' +
          ref.line +
          '\n' +
          (text.length > FIELD_LIMIT ? text : display(record))
      )
  }
  return { message, input, output, raw, attachments }
}
export type Inspection = Awaited<ReturnType<typeof inspectTrace>>
