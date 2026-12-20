// Independent of the SDK. Compare only recorded fields and source locations.
// No transcript data, dynamic names or paths are included in diagnostics.
import { posix } from 'node:path'

function append(map, line, value) {
  if (!map.has(line)) map.set(line, [])
  map.get(line).push(value)
}

function unique(map, key, item) {
  map.set(key, map.has(key) ? null : item)
}

export class CompletionEvidence {
  patches = new Map()
  writes = new Map()
  replies = new Map()
  calls = new Map()
  outcomes = new Map()
  constructor(result, trace, stats, check) {
    this.stats = stats
    this.check = check
    this.tools = result.activity.tools
    this.diagnostics = result.diagnostics
    for (const file of result.fileAudit.changes)
      for (const patch of file.patches) append(this.patches, patch.sourceRef?.line, { file, patch })
    for (const event of result.trajectory)
      if (event.kind === 'assistant') append(this.replies, event.refs[0]?.line, event)
    this.trace = trace
    if (trace) {
      this.messages = new Set(trace.messages.filter((m) => m.role === 'assistant').map((m) => m.source.line))
      for (const file of trace.files)
        if (file.operation !== 'read') append(this.writes, file.source.line, file)
    }
  }

  observe(row, at, turn) {
    const p = row?.payload,
      line = at.line
    if (row?.type === 'response_item' && p?.type === 'function_call' && p.call_id && turn) {
      unique(this.calls, JSON.stringify([turn, p.call_id]), { line, name: p.name, namespace: p.namespace })
    }
    if (row?.type !== 'event_msg') return
    const item = p?.type === 'item_completed' ? p.item : undefined
    if (p?.type === 'patch_apply_end' || item?.type === 'FileChange') {
      verifyPatch(
        row,
        this.patches.get(line) ?? [],
        this.stats,
        this.check,
        this.trace ? (this.writes.get(line) ?? []) : undefined,
        at
      )
      this.patches.delete(line)
      this.writes.delete(line)
    }
    if (
      item?.type === 'AgentMessage' &&
      item.delivery === 'async' &&
      Array.isArray(item.content) &&
      item.content.some((part) => part?.type === 'Text' && typeof part.text === 'string' && part.text)
    ) {
      this.stats.asyncMessages = (this.stats.asyncMessages ?? 0) + 1
      const replies = this.replies.get(line)
      this.check('async message', replies?.length === 1 && replies[0].refs.length === 1 && !replies[0].step)
      if (this.trace && this.trace.matchingMessages === this.trace.messages.length)
        this.check('async trace message', this.messages.has(line))
    }
    if (item?.type === 'McpToolCall' && p.turn_id && item.id) {
      const failed = !!(item.error || item.result?.isError || item.result?.is_error)
      const valid =
        item.status === 'completed' ? !failed : item.status === 'failed' && (failed || item.result == null)
      unique(
        this.outcomes,
        JSON.stringify([p.turn_id, item.id]),
        valid ? { line, server: item.server, name: item.tool, status: item.status } : null
      )
    }
  }

  verify() {
    this.check('patch source', this.patches.size === 0)
    this.check('patch trace source', this.writes.size === 0)
    if (!this.outcomes.size) return
    const direct = new Map(
      this.tools.filter((t) => t.origin === 'direct').map((t) => [t.sourceRefs[0]?.line, t])
    )
    const conflicts = new Set(
      this.diagnostics.filter((d) => d.code === 'TOOL_RESULT_CONFLICT').map((d) => d.sourceRef?.line)
    )
    for (const [key, end] of this.outcomes) {
      const call = this.calls.get(key)
      if (!end || !call || call.name !== end.name || call.namespace !== 'mcp__' + end.server) continue
      const t = direct.get(call.line)
      this.stats.mcpChecked = (this.stats.mcpChecked ?? 0) + 1
      this.check('MCP source', t?.category === 'mcp' && t.sourceRefs.some((ref) => ref.line === end.line))
      this.check(
        'MCP outcome',
        t?.status === end.status || (t?.status === 'unknown' && conflicts.has(end.line))
      )
    }
  }
}

// Compare the original change map with the projected patches on that physical
// line. Paths are labels only. Do not resolve them against the host filesystem.
function verifyPatch(row, actual, stats, check, trace, at) {
  const p = row.payload
  const modern = p.type === 'item_completed'
  const event = modern ? p.item : p
  const success = modern
    ? event.status === 'completed'
    : event.success === true || ['completed', 'success', 'succeeded'].includes(event.status)
  if (
    !success ||
    event.success === false ||
    event.is_error ||
    event.exit_code ||
    ['failed', 'declined'].includes(event.status)
  ) {
    check('unsuccessful patch', actual.length === 0 && !trace?.length)
    return
  }
  const entries = Object.entries(event.changes ?? {}).filter(
    ([path, item]) => path && ['add', 'delete', 'update'].includes(item?.type)
  )
  stats.patchEvents = (stats.patchEvents ?? 0) + 1
  stats.fileChanges = (stats.fileChanges ?? 0) + entries.length
  check('patch count', actual.length === entries.length)
  const matches = (path, raw) => {
    const target = posix.normalize(raw.replaceAll('\\', '/'))
    return path === target || (!posix.isAbsolute(target) && path?.endsWith('/' + target))
  }
  for (const [name, item] of entries) {
    if (trace) {
      const match = trace.findIndex(
        (f) =>
          f.path === name &&
          f.operation === item.type &&
          f.source.byteStart === at.byteStart &&
          f.source.byteEnd === at.byteEnd
      )
      check('patch trace evidence', match >= 0)
      if (match >= 0) trace.splice(match, 1)
    }
    const rawMove = item.move_path ?? item.movePath
    const move = item.type === 'update' && typeof rawMove === 'string' ? rawMove : undefined
    const op = move ? 'move' : { add: 'create', delete: 'delete', update: 'modify' }[item.type]
    const i = actual.findIndex(
      ({ file, patch }) =>
        file.originalPaths.includes(name) &&
        (patch.callId ?? null) === ((modern ? event.id : event.call_id) ?? null) &&
        patch.operation === op &&
        matches(patch.path, move || name) &&
        (!move || matches(patch.oldPath, name))
    )
    check('patch evidence', i >= 0)
    if (i >= 0) {
      const [{ patch }] = actual.splice(i, 1)
      if (
        item.type !== 'update' &&
        typeof item.content === 'string' &&
        item.unified_diff == null &&
        item.unifiedDiff == null
      ) {
        const count =
          (item.content.match(/\n/g)?.length ?? 0) +
          Number(item.content !== '' && !item.content.endsWith('\n'))
        check('patch content count', (item.type === 'add' ? patch.additions : patch.deletions) === count)
      }
    }
  }
  if (trace) check('patch trace count', trace.length === 0)
}
