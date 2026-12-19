import type { SessionCompressionRecord as Entry, TraceEvent, TraceKind } from '../types.js'

const kinds: Record<Entry['kind'], TraceKind> = {
  metadata: 'meta',
  developer: 'developer',
  system: 'system',
  context: 'context',
  user: 'user',
  assistant: 'assistant',
  reasoning: 'reasoning',
  'tool-call': 'tool',
  'tool-result': 'result',
  compaction: 'compact',
  token: 'token',
  event: 'event',
  invalid: 'error',
  unknown: 'event'
}

// A source line owns its bytes exactly once, even when several decoded subcalls reference the same result.
export function archiveEvents(rows: Entry[], trace: TraceEvent[], raw: boolean) {
  const owners = new Map<number, TraceEvent>()
  const linked = new Map<number, number>()
  const lineIds = new Map(rows.map((row) => [row.line, row.id]))
  const calls = new Map<string, number>()
  for (const event of trace) {
    const first = event.refs[0].line
    if (!owners.has(first)) owners.set(first, event)
    if (event.tool) calls.set(event.tool.id, first)
    if (event.tool?.continuationTargetId) {
      const parent = calls.get(event.tool.continuationTargetId)
      if (parent) linked.set(first, parent)
    }
    if (event.tool) for (const ref of event.refs.slice(1)) linked.set(ref.line, first)
  }
  return rows.map((row): TraceEvent => {
    const owner = owners.get(row.line)
    const parent = row.mirrorOf ? rows[row.mirrorOf - 1]?.line : linked.get(row.line)
    const parentId = !raw && parent && parent < row.line ? lineIds.get(parent) : undefined
    const tool = raw ? undefined : owner?.tool
    const kind = raw
      ? kinds[row.kind]
      : parentId && row.kind === 'tool-call'
        ? 'subtool'
        : (owner?.kind ?? kinds[row.kind])
    const label = raw ? [row.recordType, row.payloadType].filter(Boolean).join(' / ') : tool ? '' : row.label
    const text = row.media.length && row.payloadType === 'image_generation_end' ? '生成图片' : row.detail
    const description = !raw && owner ? owner.preview.replace(/ · \d+ 个附件$/, '') : text
    return {
      id: row.id,
      turn: row.turn,
      turnId: owner?.turnId,
      kind,
      refs: [row.ref],
      timestamp: row.timestamp,
      parentId,
      tool,
      preview: [label, description, row.media.length ? row.media.length + ' 个媒体' : '']
        .filter(Boolean)
        .join(' · ')
    }
  })
}

export function category(row: Entry) {
  if (row.kind === 'tool-result') return 'tools'
  if (['context', 'compaction', 'system', 'developer'].includes(row.kind)) return 'context'
  if (row.kind === 'reasoning') return 'reasoning'
  if (row.kind === 'user' || row.kind === 'assistant') return 'chat'
  return 'other'
}

export function filterArchive(
  rows: Entry[],
  { turn, tool, min = 0, filter }: { turn?: number; tool?: string; min?: number; filter?: string }
) {
  return rows.filter((row) => {
    if ((turn && turn !== row.turn) || (tool && tool !== row.toolName) || min > row.byteSize) return false
    if (filter === 'sensitive') return row.actions.includes('redact')
    if (filter === 'image' || filter === 'media')
      return row.media.some((m) => m.type.startsWith('image/') === (filter === 'image'))
    return !filter || filter === category(row)
  })
}
