import type { ArchiveExport } from '../../contracts.js'
// Adapted from the MIT reference. See vendor/README.md.
import { SessionError } from '../../types.js'
import { readBytes, readRange, sliceOf } from '../../input.js'
import { assertSource } from '../jsonl-reader.js'
import { projectImages, withImages } from '../images.js'
import type {
  SessionCompressionScan,
  SessionCompressionRecord as Entry,
  SessionCompressionReport,
  SessionCompressionRuleId as Rule,
  TraceEvent
} from '../types.js'
import { auditEngine } from '../core.js'
import { historyRange } from './scan.js'
import { rewriteRecord } from './transform.js'
import type { OutputOptions, Plan } from './rules.js'

export type Edits = { plan: Plan; options: OutputOptions; keep: Map<number, number[]> }
export type CachedEdit = { key: string; body: Blob | null }
export type Prepared = { blob: Blob; report: SessionCompressionReport; sizes: Map<number, number> }
export async function readRow(file: Blob, row: Entry) {
  return decoder.decode(await readRange(file, row.ref))
}

const decoder = new TextDecoder()
async function editedBody(
  file: File,
  row: Entry,
  selected: Rule[],
  options: OutputOptions,
  keep?: number[],
  signal?: AbortSignal
) {
  // Preserve both brackets, and keep the complete row when individual
  // media selections depend on the original attachment indices.
  const range = !keep?.length && selected.includes('compaction-history') && historyRange(file, row)
  const { byteStart, byteEnd } = row.ref
  const source = range
    ? new Blob([
        sliceOf(file, { byteStart, byteEnd: range[0] }),
        sliceOf(file, { byteStart: range[1], byteEnd })
      ])
    : sliceOf(file, row.ref)
  const bytes = await readBytes(source)
  signal?.throwIfAborted()
  const projected = row.mediaBytes >= 65536 ? projectImages(bytes, decoder) : undefined
  const images = projected?.images
  const after = rewriteRecord(projected?.small ?? bytes, row, selected, options, keep, images)
  if (after === undefined) return
  const body = images ? withImages(source, after, images) : new Blob([after])
  if (selected.length === 1 && selected[0] === 'tool-outputs' && body.size >= row.byteSize) return
  return body
}

const sources = new WeakMap<Map<number, CachedEdit>, File>()
export async function prepare(
  file: File,
  scan: SessionCompressionScan,
  edits: Edits,
  cache = new Map<number, CachedEdit>(),
  signal?: AbortSignal
): Promise<Prepared> {
  signal?.throwIfAborted()
  await assertSource(file, scan.sourceFingerprint, signal)
  const { plan, keep } = edits
  const options = { ...edits.options }
  const first = scan.rows[0]
  const prefix =
    first && first.ref.byteStart >= 3 ? await readRange(file, { byteStart: 0, byteEnd: 3 }) : undefined
  const bom = prefix?.[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf
  const run = auditEngine().audit
  run({
    records: {
      plan: {
        size: file.size,
        records: scan.rows.length,
        invalid: scan.invalidRecords,
        rules: scan.rules,
        bom
      }
    }
  })
  type Checked = [number, boolean][] | 'mismatch' | 'conflict' | { invalid: number }
  const pending: { seq: number; drop: boolean; actions: Rule[]; retained?: number[] }[] = []
  for (let i = 0; i < scan.rows.length; i += 2048) {
    signal?.throwIfAborted()
    const check = scan.rows.slice(i, i + 2048).map((r) => {
      const actions = plan.get(r.sequence)
      return [
        [r.sequence, r.ref.byteStart, r.ref.byteEnd, r.end, r.byteSize],
        actions?.length ? [r.line, r.actions, actions] : null
      ]
    })
    const result = run<Checked>({ records: { check } })
    if (result === 'mismatch') throw new SessionError('SOURCE_MISMATCH')
    if (result === 'conflict') throw new Error('整条删除与字段操作不能同时使用')
    if (!Array.isArray(result)) throw new Error('第 ' + result.invalid + ' 行包含无效操作')
    for (const [seq, drop] of result)
      pending.push({ seq, drop, actions: plan.get(seq)!.slice(), retained: keep.get(seq)?.slice() })
  }
  // Prepare a complete revision before publishing any caller-owned edits.
  const previous = sources.get(cache) === file ? cache : undefined
  const staged = new Map<number, CachedEdit>()
  const sizes = new Map<number, number>()
  if (![options.threshold, options.head, options.tail].every((v) => Number.isSafeInteger(v) && v >= 0))
    throw new RangeError('Invalid output budget')
  for (const n of plan.keys()) if (scan.rows[n - 1]?.sequence !== n) throw new RangeError('Unknown record')
  for (const { seq, drop, actions, retained } of pending) {
    signal?.throwIfAborted()
    const key = JSON.stringify([actions, actions.includes('tool-outputs') ? options : null, retained])
    let edit = previous?.get(seq)
    if (edit?.key !== key) {
      const body = drop
        ? null
        : await editedBody(file, scan.rows[seq - 1], actions, options, retained, signal)
      if (body === undefined) continue
      edit = { key, body }
    }
    staged.set(seq, edit)
    sizes.set(seq, edit.body?.size ?? 0)
  }
  signal?.throwIfAborted()
  const { manifest, parts, report } = run<ArchiveExport>({ records: { commit: [...sizes] } })
  const slices: BlobPart[] = bom ? [prefix, manifest] : [manifest]
  for (const [start, end, seq] of parts) {
    if (start < end) slices.push(sliceOf(file, { byteStart: start, byteEnd: end }))
    if (seq) slices.push(staged.get(seq)!.body!)
  }
  const blob = manifest ? new Blob(slices, { type: 'application/x-ndjson;charset=utf-8' }) : file
  if (blob.size !== report.outputBytes) throw new SessionError('SOURCE_MISMATCH')
  cache.clear()
  for (const [seq, edit] of staged) cache.set(seq, edit)
  sources.set(cache, file)
  return { blob, report, sizes }
}

export async function conversation(file: File, events: TraceEvent[], signal?: AbortSignal) {
  const parts: BlobPart[] = ['# Codex Session\n']
  const reader = auditEngine()
  let turn = -1
  for (const event of events) {
    signal?.throwIfAborted()
    if (event.kind !== 'assistant' && event.kind !== 'user') continue
    const ref = event.refs[0]
    const text = reader.record<string>('markdown', await readRange(file, ref))
    if (event.turn !== turn) {
      turn = event.turn
      parts.push('\n## Turn ' + turn + '\n')
    }
    parts.push(
      '\n### ' +
        (event.kind === 'assistant' ? 'Assistant' : 'User') +
        '\n\n' +
        (text || '[无文本内容]') +
        '\n'
    )
  }
  return new Blob(parts, { type: 'text/markdown;charset=utf-8' })
}
