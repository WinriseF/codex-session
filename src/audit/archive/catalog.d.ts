import type { ArchiveEffect, ArchiveOutput } from '../../contracts.js'
import type { SessionCompressionRuleId as Rule, SessionCompressionRecordKind, TraceKind } from '../types.js'

export const catalog: {
  safe: Rule[]
  extra: Rule[]
  drop: Rule[]
  defaults: ArchiveOutput
  effects: Record<Rule, ArchiveEffect>
  kinds: Record<
    SessionCompressionRecordKind,
    [TraceKind, 'tools' | 'context' | 'chat' | 'other' | 'reasoning']
  >
}
