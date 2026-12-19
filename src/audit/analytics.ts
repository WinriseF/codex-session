// Pure projections, usable in the UI without loading WASM or a Worker.
export { UNKNOWN_PROJECT, localDateKey, normalizeProjectKey } from './grouping.js'
export {
  tokenMetrics,
  sumCounts,
  tokenEvidence,
  peakUsage,
  chartSamples,
  summarizePerformance,
  commandStats
} from './metrics.js'
export {
  collectionInfo,
  collectionCoverage,
  hasCoverageGaps,
  sessionCard,
  coverageKeys,
  emptyCoverage,
  queryCollection,
  collectionQuery,
  usageBreakdown,
  priceCoverage,
  matchesIdentity,
  versionOf
} from './collection.js'
export type {
  ParseCoverage,
  SessionSummary,
  SessionCollectionFilters,
  UsageIndex,
  CollectionView,
  Bucket
} from './collection.js'
export * from './archive/editor.js'
export * from './archive/events.js'
import type {
  FileAudit,
  FileChange,
  FileChangeOperation,
  FileRead,
  SourceRef,
  ToolActivity,
  ParsedCommand,
  ProcessRun,
  CommandCategory,
  TraceEvent,
  TurnPerformance
} from './types.js'
export type FileEntry = { key: string; path: string; change?: FileChange; read?: FileRead }
export type FileMode = 'all' | 'changes' | 'reads'
export type OperationFilter = 'all' | FileChangeOperation

function searchPath(path: string) {
  return path.replaceAll('\\', '/').toLowerCase()
}

export function mergeFiles(audit: FileAudit) {
  const files = new Map<string, FileEntry>()
  for (const change of audit.changes) files.set(change.key, { key: change.key, path: change.path, change })
  for (const read of audit.reads) {
    const existing = files.get(read.key)
    if (existing) existing.read = read
    else files.set(read.key, { key: read.key, path: read.path, read })
  }
  return [...files.values()]
}

export function filterFiles(files: FileEntry[], mode: FileMode, query: string, operation: OperationFilter) {
  const search = searchPath(query.trim())
  if (!search && mode === 'all') return files
  return files.filter(({ path, change, read }) => {
    if (mode === 'reads' && !read) return false
    if (mode === 'changes' && (!change || (operation !== 'all' && !change.operations.includes(operation))))
      return false
    if (!search || searchPath(path).includes(search)) return true
    return change?.originalPaths.some((p) => searchPath(p).includes(search))
  })
}

// Several nested commands can share one exec record. Feed that record to the SDK only once.
const commandTools = new Set(['exec_command', 'shell_command', 'local_shell_call'])
export function commandSources(tools: ToolActivity[]) {
  // A stored helper can be defined or overwritten in any earlier exec cell.
  const lines = new Map<number, SourceRef>()
  let lastNested = 0
  for (const tool of tools) {
    const ref = tool.sourceRefs[0]
    if (!ref || tool.origin === 'event' || !commandTools.has(tool.normalizedName)) continue
    lines.set(ref.line, ref)
    if (tool.origin === 'exec-nested') lastNested = Math.max(lastNested, ref.line)
  }
  if (lastNested) {
    for (const tool of tools) {
      const ref = tool.sourceRefs[0]
      if (tool.origin === 'direct' && tool.normalizedName === 'exec' && ref && ref.line < lastNested)
        lines.set(ref.line, ref)
    }
  }
  return [...lines.values()].sort((a, b) => a.byteStart - b.byteStart)
}

export function commandSignature(command: { normalizedName: string; subcommand?: string }) {
  const name = command.normalizedName === 'docker-compose' ? 'docker compose' : command.normalizedName
  return `${name}${command.subcommand ? ` ${command.subcommand}` : ''}`.trim().replace(/\s+/g, ' ')
}
export type CommandRow = { id: string; process: ProcessRun; command: ParsedCommand; signature: string }
export type CommandFilter = 'all' | CommandCategory | 'failed' | 'unknown'

export function matchesCommandFilter(row: CommandRow, filter: CommandFilter) {
  if (filter === 'all') return true
  if (filter === 'failed') return row.process.status === 'failed' || row.process.status === 'interrupted'
  if (filter === 'unknown') return !['completed', 'failed', 'interrupted'].includes(row.process.status)
  return row.command.category === filter
}

export function commandRows(processes: ProcessRun[]) {
  const rows = processes.flatMap((process) =>
    (process.analysis?.commands ?? []).map((command) => ({
      id: command.id,
      process,
      command,
      signature: commandSignature(command)
    }))
  )
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.signature, (counts.get(row.signature) ?? 0) + 1)
  return {
    rows,
    signatures: [...counts].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  }
}

export function indexTrace(events: TraceEvent[], performance: TurnPerformance[]) {
  const groups = new Map<number, TraceEvent[]>()
  const children = new Map<string, number>()
  const parents = new Map<string, string>()
  const times = new Map(performance.map((turn) => [turn.id, turn.durationMs]))
  for (const event of events) {
    const group = groups.get(event.turn)
    if (group) group.push(event)
    else groups.set(event.turn, [event])
    if (event.parentId) {
      parents.set(event.id, event.parentId)
      children.set(event.parentId, (children.get(event.parentId) ?? 0) + 1)
    }
  }
  return { groups, children, parents, times, turns: Array.from(groups.keys()).filter(Boolean) }
}

export function matchEvents(events: TraceEvent[], query: string, lines?: Set<number>) {
  if (!query) return null
  query = query.toLowerCase()
  const matches = new Set<string>()
  for (const e of events) {
    const fields = [
      e.kind,
      'l' + e.refs[0]?.line,
      e.tool?.name,
      e.tool?.callId,
      e.preview,
      'turn ' + e.turn,
      e.step?.model
    ]
    // Siblings share their batch's raw source line. Only their own preview identifies an individual call.
    const sourceMatch = lines && !e.tool?.parentCallId && e.refs.some((ref) => lines.has(ref.line))
    if (sourceMatch || fields.some((field) => field?.toLowerCase().includes(query))) matches.add(e.id)
  }
  return matches
}
