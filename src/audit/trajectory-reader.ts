// Adapted from the MIT reference. See vendor/README.md.
import { auditEngine } from './core.js'
import { SessionError, type Input } from '../types.js'
import { limit } from '../wasm.js'
import { decodeExecSource } from './projection.js'
import { visitJsonlFile } from './jsonl-reader.js'
import { compactImages } from './images.js'
import type { TraceEvent } from './types.js'

function display(value: unknown) {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '')
}

// Search only displayable fields. Exclude reasoning and replacement histories.
async function loadFields(file: Input, signal: AbortSignal | undefined, maxBytes: number, query?: string) {
  const task = auditEngine()
  task.audit({ search: { limit: maxBytes, query } })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  await visitJsonlFile(
    file,
    () => {},
    undefined,
    signal,
    ({ type, payloadType: sub }) =>
      type === 'turn_context' ||
      (type === 'response_item' && (sub === 'message' || /_(call|output)$/.test(sub ?? ''))) ||
      (type === 'event_msg' && /^(user_message|agent_message|error|.*_end)$/.test(sub ?? '')),
    ({ line, type, payloadType: sub }, bytes) => {
      if (
        bytes.length >= 65536 &&
        type === 'response_item' &&
        (sub === 'message' || sub?.endsWith('_output'))
      ) {
        const small = compactImages(bytes, decoder)
        if (small !== undefined && !task.record<boolean>('search', small, line, 1)) return
      }
      task.record('search', bytes, line)
    }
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
  const reader = auditEngine()
  const attachments: string[] = []
  for (const ref of event.refs) {
    if (event.kind === 'compact' && ref.byteEnd - ref.byteStart > FIELD_LIMIT) {
      raw = (await file.slice(ref.byteStart, ref.byteStart + FIELD_LIMIT).text()) + '\n… 内容过长，已截断'
      continue
    }
    const bytes = new Uint8Array(await file.slice(ref.byteStart, ref.byteEnd).arrayBuffer())
    const value = reader.record<Inspection>('inspect', bytes)
    attachments.push(...value.attachments.slice(0, 100 - attachments.length))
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
    if (raw.length < FIELD_LIMIT) raw = bounded(raw + (raw ? '\n\n' : '') + 'L' + ref.line + '\n' + value.raw)
  }
  return { message, input, output, raw, attachments }
}
export type Inspection = {
  message: string
  input: string
  output: string
  raw: string
  attachments: string[]
}
