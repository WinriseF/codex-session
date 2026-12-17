// Adapted from the MIT reference. See vendor/README.md.
import { SessionError } from '../../types.js'
import { assertSource } from '../jsonl-reader.js'
import { projectImages, withImages } from '../images.js'
import { parseCompactionRecord, recordPayload, type CodexRecord } from '../record-utils.js'
import type {
  SessionCompressionScan,
  SessionCompressionRecord as Entry,
  SessionCompressionReport,
  SessionCompressionRuleId as Rule,
  TraceEvent
} from '../types.js'
import { messageText } from '../trajectory.js'
import { historyRange } from './scan.js'
import { rewriteRecord, withoutInlineMedia } from './transform.js'
import { dropRules, type OutputOptions, type Plan } from './rules.js'

export type Edits = { plan: Plan; options: OutputOptions; keep: Map<number, number[]> }
export type CachedEdit = { key: string; body: Blob | null }
export type Prepared = { blob: Blob; report: SessionCompressionReport; sizes: Map<number, number> }
export async function readRow(file: Blob, row: Entry) {
  return file.slice(row.ref.byteStart, row.ref.byteEnd).text()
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
    ? new Blob([file.slice(byteStart, range[0]), file.slice(range[1], byteEnd)])
    : file.slice(byteStart, byteEnd)
  const bytes = new Uint8Array(await source.arrayBuffer())
  signal?.throwIfAborted()
  const projected = row.mediaBytes >= 65536 ? projectImages(bytes, decoder) : undefined
  const images = projected?.images
  const original: CodexRecord = projected?.record ?? parseCompactionRecord(decoder.decode(bytes))
  const edited = rewriteRecord(original, row, selected, options, keep, images)
  const after = JSON.stringify(edited)
  // Field deletion always changes the object. Avoid a second serialization.
  if (
    Object.keys(recordPayload(original)).length === Object.keys(edited.payload).length &&
    after === JSON.stringify(original)
  )
    return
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
  // Never apply stale or invalid bounds to a new byte stream.
  let previous = 0
  for (const [i, row] of scan.rows.entries()) {
    const { byteStart, byteEnd } = row.ref
    if (
      row.sequence !== i + 1 ||
      !Number.isSafeInteger(byteStart) ||
      !Number.isSafeInteger(byteEnd) ||
      !Number.isSafeInteger(row.end) ||
      byteStart < previous ||
      byteEnd <= byteStart ||
      byteEnd - byteStart !== row.byteSize ||
      row.end < byteEnd ||
      row.end - byteEnd > 2 ||
      row.end > file.size
    )
      throw new SessionError('SOURCE_MISMATCH')
    previous = row.end
  }
  if (sources.get(cache) !== file) {
    cache.clear()
    sources.set(cache, file)
  }
  const { plan, options, keep } = edits
  if (![options.threshold, options.head, options.tail].every((v) => Number.isSafeInteger(v) && v >= 0))
    throw new RangeError('Invalid output budget')
  for (const n of plan.keys()) if (scan.rows[n - 1]?.sequence !== n) throw new RangeError('Unknown record')
  const sizes = new Map<number, number>()
  const parts: BlobPart[] = []
  const counts = new Map<Rule, number>()
  let droppedRecords = 0,
    rewrittenRecords = 0
  const first = scan.rows[0]
  const bom =
    first &&
    first.ref.byteStart >= 3 &&
    new Uint8Array(await file.slice(0, 3).arrayBuffer()).join(',') === '239,187,191'
      ? 3
      : 0
  let cursor = bom
  for (const row of scan.rows) {
    signal?.throwIfAborted()
    const seq = row.sequence
    const selected = plan.get(seq)
    if (!selected?.length) {
      cache.delete(seq)
      continue
    }
    if (!selected.every((rule) => row.actions.includes(rule)))
      throw new Error('第 ' + row.line + ' 行包含无效操作')
    const drop = selected.some((rule) => dropRules.has(rule))
    if (drop && selected.length !== 1) throw new Error('整条删除与字段操作不能同时使用')
    const key = JSON.stringify([selected, selected.includes('tool-outputs') ? options : null, keep.get(seq)])
    let edit = cache.get(seq)
    if (edit?.key !== key) {
      if (drop) edit = { key, body: null }
      else {
        const body = await editedBody(file, row, selected, options, keep.get(seq), signal)
        if (!body) {
          cache.delete(seq)
          continue
        }
        edit = { key, body }
      }
      cache.set(seq, edit)
    }
    if (cursor < row.ref.byteStart) parts.push(file.slice(cursor, row.ref.byteStart))
    if (edit.body) {
      parts.push(edit.body)
      cursor = row.ref.byteEnd
      rewrittenRecords++
    } else {
      cursor = row.end
      droppedRecords++
    }
    sizes.set(seq, edit.body?.size ?? 0)
    for (const id of selected) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  if (cursor < file.size) parts.push(file.slice(cursor))
  if (sizes.size) {
    const manifest = {
      type: 'audit_compaction_meta',
      payload: {
        version: 2,
        source_bytes: file.size,
        selections: Array.from(counts, ([rule_id, records]) => ({ rule_id, records }))
      }
    }
    parts.unshift(JSON.stringify(manifest) + '\n')
  }
  if (bom) parts.unshift(file.slice(0, bom))
  const blob = sizes.size ? new Blob(parts, { type: 'application/x-ndjson;charset=utf-8' }) : file
  const report = {
    sourceBytes: file.size,
    outputBytes: blob.size,
    sourceRecords: scan.rows.length,
    outputRecords: scan.rows.length - droppedRecords + Number(sizes.size > 0),
    droppedRecords,
    rewrittenRecords,
    invalidRecords: scan.invalidRecords,
    rules: scan.rules
      .filter((rule) => counts.has(rule.id))
      .map((rule) => ({ ...rule, affectedRecords: counts.get(rule.id)! }))
  }
  return { blob, report, sizes }
}

export async function conversation(file: File, events: TraceEvent[], signal?: AbortSignal) {
  const parts: BlobPart[] = ['# Codex Session\n']
  let turn = -1
  for (const event of events) {
    signal?.throwIfAborted()
    if (event.kind !== 'assistant' && event.kind !== 'user') continue
    const ref = event.refs[0]
    const text = withoutInlineMedia(
      messageText(JSON.parse(await file.slice(ref.byteStart, ref.byteEnd).text()))
    )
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
