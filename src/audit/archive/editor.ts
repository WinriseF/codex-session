import type { SessionCompressionRecord as Entry, SessionCompressionRuleId as Rule } from '../types.js'
import { catalog } from './catalog.js'

export type Preset = 'audit' | 'deep' | 'custom'
export type OutputOptions = { threshold: number; head: number; tail: number }
export const defaults: OutputOptions = { threshold: 65536, head: 49152, tail: 16384 }
export const rules: Record<Rule, [string, string]> = {
  'event-messages': ['消息副本', '仅移除已与同一回合主消息配对的事件正文，保留附件与事件时间。'],
  'runtime-context': ['重复环境', '保留首次记录与变化，仅清理连续相同的环境字段。'],
  'duplicate-records': ['重复记录', '移除同一回合完全相同的重复用量或开发者载荷。'],
  'rate-limits': ['重复限额', '保留首次及变化的速率限制快照。'],
  'internal-metadata': ['透传元数据', '移除内部透传字段。'],
  reasoning: ['推理记录', '移除推理正文及其加密载荷，保留用量统计。'],
  'compaction-history': ['历史上下文', '移除 replacement_history，可能包含独有的历史内容。'],
  'runtime-snapshots': ['运行快照', '移除 world_state 与线程设置事件。'],
  'tool-outputs': ['超长输出', '按 UTF-8 字节保留文本首尾，保留结构化状态与关联标识。'],
  'inline-media': ['内嵌媒体', '将内嵌图片、音视频替换为类型和大小说明。'],
  redact: ['疑似凭据', '掩盖识别到的密钥或令牌，不能保证完全脱敏。'],
  'conversation-user': ['删除用户消息', '只删除本条，其他副本可能仍含正文。'],
  'conversation-assistant': ['删除助手回复', '只删除本条，其他副本可能仍含正文。'],
  'conversation-tools': ['删除工具记录', '可能断开调用与结果的关联。'],
  record: ['删除整条', '只删除当前原始记录，可能影响审计结果。']
}
const [safe, extra, drop] = catalog
export const safeRules = safe
export const deepRules = [...safe, ...extra]
export const dropRules = new Set(drop)
export type Plan = Map<number, Rule[]>
export function choose(plan: Plan, row: Entry, rule: Rule, enabled: boolean) {
  const current = plan.get(row.sequence) ?? []
  if (current.includes(rule) === enabled) return
  const next = enabled
    ? dropRules.has(rule)
      ? [rule]
      : [...current.filter((r) => !dropRules.has(r)), rule]
    : current.filter((r) => r !== rule)
  if (next.length) plan.set(row.sequence, next)
  else plan.delete(row.sequence)
}
// Keeping media takes precedence over a containing record or history deletion.
export function setMedia(
  plan: Plan,
  keep: Map<number, number[]>,
  row: Entry,
  indices: number[],
  preserve: boolean
) {
  const current = plan.get(row.sequence) ?? []
  const removed = mediaRemoved(row, current, keep.get(row.sequence))
  if (indices.every((index) => removed[index] === !preserve)) return
  const retained = new Set(removed.flatMap((drop, i) => (drop ? [] : [i])))
  for (const index of indices) {
    if (preserve) retained.add(index)
    else retained.delete(index)
  }
  const protectHistory = Array.from(retained).some((i) => row.media[i].history)
  const fields = current.filter((r) => !dropRules.has(r) && (!protectHistory || r !== 'compaction-history'))
  if (fields.length) plan.set(row.sequence, fields)
  else plan.delete(row.sequence)
  choose(plan, row, 'inline-media', retained.size < row.media.length)
  keep.set(row.sequence, [...retained])
}
export function mediaRemoved(row: Entry, selected: Rule[], keep: number[] = []) {
  if (selected.some((rule) => dropRules.has(rule))) return row.media.map(() => true)
  const retained = new Set(keep)
  return row.media.map(
    (item, i) =>
      (item.history && selected.includes('compaction-history')) ||
      (selected.includes('inline-media') && !retained.has(i))
  )
}

export type ArchiveChange =
  { restore: true } | { rule: Rule; enabled: boolean } | { preserve: boolean; index?: number }
export function editArchive(
  edits: { plan: Plan; keep: Map<number, number[]> },
  targets: Entry[],
  change: ArchiveChange
) {
  const plan = new Map(edits.plan),
    keep = new Map(edits.keep)
  for (const row of targets) {
    if ('restore' in change) {
      plan.delete(row.sequence)
      keep.delete(row.sequence)
    } else if ('rule' in change) {
      const { rule, enabled } = change
      if (!row.actions.includes(rule)) continue
      choose(plan, row, rule, enabled)
      if (rule === 'inline-media' || dropRules.has(rule)) keep.delete(row.sequence)
      if (rule === 'inline-media' && !enabled)
        setMedia(
          plan,
          keep,
          row,
          row.media.map((_, i) => i),
          true
        )
    } else {
      const indices =
        change.index !== undefined
          ? [change.index]
          : row.media.flatMap((m, i) => (m.type.startsWith('image/') ? [i] : []))
      if (indices.length) setMedia(plan, keep, row, indices, change.preserve)
    }
  }
  return { plan, keep }
}

export function archiveSelection(rows: Entry[], draft: { plan: Plan; keep: Map<number, number[]> }) {
  const sensitive = rows.filter((row) => row.actions.includes('redact')).length
  const mediaCount = rows.reduce(
    (n, row) =>
      row.media.length
        ? n +
          mediaRemoved(row, draft.plan.get(row.sequence) ?? [], draft.keep.get(row.sequence)).filter(Boolean)
            .length
        : n,
    0
  )

  return { sensitive, mediaCount }
}
