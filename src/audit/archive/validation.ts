// Adapted from the MIT reference. See vendor/README.md.
import { visitJsonlFile } from '../jsonl-reader.js'
import { defaults, dropRules } from './rules.js'
import { auditEngine } from '../core.js'
import { readBytes, sliceOf } from '../../input.js'
import type { CachedEdit, Edits } from './export.js'
import { estimateApiCost, type PriceCatalog } from '../api-cost.js'
import type { SourceRef, SessionParseResult, SessionCompressionRecord as Entry } from '../types.js'
export type Check = import('../../contracts.js').ArchiveCheck

async function sameBytes(left: Blob, right: Blob, signal?: AbortSignal) {
  if (left.size !== right.size) return false
  // Inline attachments can make a single call hundreds of MiB.
  const page = 1024 ** 2
  for (let start = 0; start < left.size; start += page) {
    signal?.throwIfAborted()
    const range = { byteStart: start, byteEnd: Math.min(start + page, left.size) }
    const l = await readBytes(left.size <= page ? left : sliceOf(left, range), signal)
    const r = await readBytes(right.size <= page ? right : sliceOf(right, range), signal)
    for (let j = 0; j < l.length; j++) if (l[j] !== r[j]) return false
  }
  return true
}

// Compare content in order, ignoring physical offsets and sequence numbers that change after export.
export async function compareAudit(
  original: SessionParseResult,
  source: File,
  result: SessionParseResult,
  output: File,
  signal?: AbortSignal,
  catalog?: PriceCatalog
) {
  const reader = auditEngine()
  const run = reader.audit
  const sides = [original, result]
  // Compare row contents lazily from immutable Blobs. The native verifier
  // receives only counts and the first differing zero-based position.
  async function bodies<T>(select: (r: SessionParseResult) => T[], same: (a: T, b: T) => Promise<boolean>) {
    const [a, b] = sides.map(select)
    let i = 0
    while (i < a.length && i < b.length) {
      signal?.throwIfAborted()
      if (!(await same(a[i], b[i]))) break
      i++
    }
    return [a.length, b.length, i === a.length && i === b.length ? null : i]
  }
  const text = async (file: File, ref: SourceRef) =>
    reader.record<string>('message', await readBytes(sliceOf(file, ref), signal))
  const messages = await bodies(
    (r) => r.trajectory.filter((e) => e.kind === 'user' || e.kind === 'assistant'),
    async (a, b) =>
      a.kind === b.kind &&
      a.turn === b.turn &&
      a.turnId === b.turnId &&
      (await text(source, a.refs[0])) === (await text(output, b.refs[0]))
  )
  const calls = await bodies(
    (r) => r.activity.tools.filter((t) => t.origin === 'direct'),
    async (a, b) => {
      const src = a.sourceRefs[0],
        dest = b.sourceRefs[0]
      const left = sliceOf(source, src)
      const right = sliceOf(output, dest)
      return sameBytes(left, right, signal)
    }
  )
  function pages(group: string, read: (r: SessionParseResult) => unknown[]) {
    const [left, right] = sides.map(read)
    for (let i = 0; i < Math.max(left.length, right.length); i += 256) {
      signal?.throwIfAborted()
      run({ compare: { [group]: [left.slice(i, i + 256), right.slice(i, i + 256)] } })
    }
  }
  pages('tools', (r) => r.activity.tools)
  pages('commands', (r) =>
    r.processes.flatMap((p) => p.analysis?.commands.map((c) => [p.cwd, c.raw, p.exitCode, p.status]) ?? [])
  )
  pages('reads', (r) => r.fileAudit.reads.map((f) => [f.path, f.count]))
  pages('patches', (r) => r.fileAudit.changes.flatMap((f) => f.patches))
  pages('samples', (r) => r.tokenUsage.samples)
  pages('diagnostics', (r) => r.diagnostics)
  const totals = sides.map(({ tokenUsage: usage, meta }) => {
    const amount = catalog && estimateApiCost(usage, catalog)?.total
    return {
      tokens: [
        usage.total,
        usage.contextWindow,
        usage.complete,
        [meta.models, usage.scope, meta.forkedFromId, meta.isSubagent]
      ],
      display: usage.total?.total.toLocaleString() ?? '—',
      price: catalog && [amount, amount === undefined ? '—' : '$' + amount.toFixed(5)]
    }
  })
  signal?.throwIfAborted()
  const checks = run<Check[]>({ compare: { finish: [messages, calls, totals] } })
  for (const c of checks) if (c.equal) c.difference = undefined
  return checks
}

// Match physical records by their surviving position, including blank lines,
// an optional generated manifest and whole-record deletions. Retain only
// references to rows containing attachments, never the output bodies.
async function outputMedia(output: File, rows: Entry[], edits: Edits, signal: AbortSignal) {
  const refs = new Map<number, SourceRef>()
  const reader = auditEngine()
  reader.audit({ records: { begin: defaults.threshold } })
  let manifest = false
  let records = 0
  await visitJsonlFile(output, reader, signal, ({ row }) => {
    records = row.sequence
    if (row.sequence === 1) manifest = row.recordType === 'audit_compaction_meta' && !row.media.length
    if (row.media.length) refs.set(row.sequence, row.ref)
  })
  const dropped = (row: Entry) => edits.plan.get(row.sequence)?.some((rule) => dropRules.has(rule))
  const surviving = rows.reduce((n, row) => n + Number(!dropped(row)), 0)
  let seq = records - surviving
  if (seq !== 0 && !(seq === 1 && manifest)) throw new Error('附件核验失败，输出记录与计划不一致')
  const actual = new Map<number, Blob>()
  for (const row of rows) {
    if (dropped(row)) continue
    const ref = refs.get(++seq)
    if (!ref) continue
    if (!row.media.length) throw new Error('第 ' + row.line + ' 行出现计划外附件')
    actual.set(row.sequence, sliceOf(output, ref))
  }
  return actual
}

// Standalone editor previews may compare cached edits. Final verification
// always passes the exported File and never trusts a cached body.
export async function compareMedia(
  source: File,
  rows: Entry[],
  edits: Edits,
  cache: Map<number, CachedEdit>,
  signal: AbortSignal,
  output?: File
) {
  signal.throwIfAborted()
  const actual = output && (await outputMedia(output, rows, edits, signal))
  let before = 0,
    after = 0
  const reader = auditEngine()
  for (const row of rows) {
    if (!row.media.length) continue
    signal.throwIfAborted()
    before += row.media.length
    const edit = actual ? undefined : cache.get(row.sequence)
    const body = actual ? actual.get(row.sequence) : edit?.body
    if (actual && !edits.plan.get(row.sequence)?.length) {
      if (!body || !(await sameBytes(sliceOf(source, row.ref), body, signal)))
        throw new Error('第 ' + row.line + ' 行的未编辑附件记录发生变化')
      signal.throwIfAborted()
      after += row.media.length
      continue
    }
    if (!actual && !edit) {
      after += row.media.length
      continue
    }
    reader.audit({
      records: { options: { rules: edits.plan.get(row.sequence), keep: edits.keep.get(row.sequence) } }
    })
    reader.record('retained', await readBytes(sliceOf(source, row.ref), signal))
    signal.throwIfAborted()
    const count = reader.record<number | null>(
      'compareMedia',
      body ? await readBytes(body, signal) : new Uint8Array()
    )
    signal.throwIfAborted()
    if (count === null) throw new Error('第 ' + row.line + ' 行的附件与保留计划不一致，已停止导出')
    after += count
  }
  return { label: '内嵌媒体 · 按计划', before: String(before), after: String(after), equal: true }
}
