// Adapted from the MIT reference. See vendor/README.md.
import { auditEngine } from '../core.js'
import type { CachedEdit, Edits } from './export.js'
import { estimateApiCost, type PriceCatalog } from '../api-cost.js'
import type { SourceRef, SessionParseResult, SessionCompressionRecord as Entry } from '../types.js'
export type Check = { label: string; before: string; after: string; equal: boolean; difference?: number }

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
    reader.record<string>(
      'message',
      new Uint8Array(await file.slice(ref.byteStart, ref.byteEnd).arrayBuffer())
    )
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
      return (
        (await source.slice(src.byteStart, src.byteEnd).text()) ===
        (await output.slice(dest.byteStart, dest.byteEnd).text())
      )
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
    const amount =
      catalog && estimateApiCost(usage, catalog, meta.models.length === 1 ? meta.model : undefined)?.total
    return {
      tokens: [usage.total, usage.contextWindow, usage.complete, meta.models],
      display: usage.total?.total.toLocaleString() ?? '—',
      price: catalog && [amount, amount === undefined ? '—' : '$' + amount.toFixed(5)]
    }
  })
  signal?.throwIfAborted()
  const checks = run<Check[]>({ compare: { finish: [messages, calls, totals] } })
  for (const c of checks) if (c.equal) c.difference = undefined
  return checks
}

// Untouched ranges use original Blob slices. Compare each retained payload in edited lines byte-for-byte.
export async function compareMedia(
  source: File,
  rows: Entry[],
  edits: Edits,
  cache: Map<number, CachedEdit>,
  signal: AbortSignal
) {
  let before = 0,
    after = 0
  const reader = auditEngine()
  for (const row of rows) {
    if (!row.media.length) continue
    signal.throwIfAborted()
    before += row.media.length
    const edit = cache.get(row.sequence)
    if (!edit) {
      after += row.media.length
      continue
    }
    reader.audit({
      records: { options: { rules: edits.plan.get(row.sequence), keep: edits.keep.get(row.sequence) } }
    })
    reader.record(
      'retained',
      new Uint8Array(await source.slice(row.ref.byteStart, row.ref.byteEnd).arrayBuffer())
    )
    signal.throwIfAborted()
    const count = reader.record<number | null>(
      'compareMedia',
      edit.body ? new Uint8Array(await edit.body.arrayBuffer()) : new Uint8Array()
    )
    signal.throwIfAborted()
    if (count === null) throw new Error('第 ' + row.line + ' 行的附件与保留计划不一致，已停止导出')
    after += count
  }
  return { label: '内嵌媒体 · 按计划', before: String(before), after: String(after), equal: true }
}
