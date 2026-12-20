// Adapted from the MIT reference. See vendor/README.md.
import { auditEngine } from './core.js'
import { SessionError, type Input } from '../types.js'
import { limit } from '../wasm.js'
import { readBytes, sliceOf } from '../input.js'
import { decodeExecSource } from './projection.js'
import { visitJsonlFile } from './jsonl-reader.js'
import type { TraceEvent } from './types.js'

function display(value: unknown) {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '')
}

// Search only displayable fields. Exclude reasoning and replacement histories.
async function loadFields(file: Input, signal: AbortSignal | undefined, maxBytes: number, query?: string) {
  const task = auditEngine()
  task.audit({ search: { limit: maxBytes, query } })
  await visitJsonlFile(file, task, signal)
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
  if (text.length <= FIELD_LIMIT) return text
  const end = text.codePointAt(FIELD_LIMIT - 1)! > 0xffff ? FIELD_LIMIT - 1 : FIELD_LIMIT
  return text.slice(0, end) + '\n… 内容过长，已截断'
}

export function inspectTrace(file: File, event: TraceEvent) {
  return inspectRecord(file, event)
}

/** @internal */
export async function inspectRecord(file: File, event: TraceEvent, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const reader = auditEngine()
  let input = event.resolvedInput === undefined ? '' : bounded(display(event.resolvedInput))
  reader.audit({ records: { inspect: event.refs.map((r) => r.line) } })
  for (const ref of event.refs) {
    const part = sliceOf(file, ref)
    if (event.kind === 'compact' && part.size > FIELD_LIMIT) {
      reader.record(
        'inspectPrefix',
        await readBytes(sliceOf(part, { byteStart: 0, byteEnd: FIELD_LIMIT }), signal)
      )
      continue
    }
    const candidate = reader.record<string | undefined>('inspect', await readBytes(part, signal))
    if (!input && candidate) {
      const parent = event.tool?.parentCallId
      const child = parent
        ? decodeExecSource(candidate, parent).calls.find((c) => c.id === event.tool?.callId)
        : undefined
      input = child ? bounded(display(child.input ?? child.inputSource ?? child.source)) : candidate
    }
  }
  const view = reader.audit<Inspection>({ records: 'finishInspection' })
  view.input = input
  return view
}
export type Inspection = import('../contracts.js').TraceInspection
