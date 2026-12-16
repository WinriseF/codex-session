// Adapted from the MIT reference. See vendor/README.md.
import { auditTask, smallCommand } from './core.js'
import {
  isReadCommandName,
  isSearchCommandName,
  normalizeCommandName,
  tokenizeCommand
} from './command-semantics.js'
import type { PatchAnalyzer } from './patch-analysis.js'
import { asObject, asString, isObject } from './record-utils.js'
import { toolLeafName } from './tool-record.js'
import type {
  EventStatus,
  FileAudit,
  FileChange,
  FileChangeOperation,
  FilePatch,
  FileRead,
  ProcessRun,
  SourceRef
} from './types.js'

type EvidenceContext = {
  sequence: number
  timestamp?: string
  callId?: string
  cwd?: string
  sourceRefs: SourceRef[]
  operationId?: string
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'absolute_path', 'absolutePath']
const READ_TOOL_NAMES = new Set(['read_file', 'read_text_file', 'read_media_file', 'view_image'])
const SEARCH_TOOL_NAMES = new Set(['search_files', 'search_file', 'find_files', 'glob', 'grep'])
function cleanPath(value: string) {
  return value
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/[;,]$/, '')
}

function normalizedPath(value: string, cwd?: string) {
  return smallCommand<{ key: string; path: string } | null>({ path: { value, cwd } })
}

function operationFromPatchType(type: string): FileChangeOperation {
  if (type === 'add') return 'create'
  if (type === 'delete') return 'delete'
  return 'modify'
}

function structuredPaths(input: unknown) {
  if (typeof input === 'string') return [input]
  if (!isObject(input)) return []
  return PATH_KEYS.flatMap((key) => {
    const value = input[key]
    if (typeof value === 'string') return [value]
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
    return []
  })
}

type ReadInput = { id: string; cwd?: string; command?: string; args: [string, boolean][] }
type Group = { key: string; path: string; indices: number[] }

export class FileEvidenceCollector {
  private reads = new Map<string, FileRead>()
  private inputs: ReadInput[] = []
  private sources: { context: EvidenceContext; status: EventStatus }[] = []
  private byCall = new Map<string, number[]>()
  private changes = new Map<string, FileChange>()
  private readOperations = 0
  private searchOperations = 0
  private patchAttempts = 0
  private failedPatchAttempts = 0
  private patchOrdinal = 0

  constructor(
    private readonly analyzePatch: PatchAnalyzer,
    seed?: FileAudit
  ) {
    if (!seed) return
    for (const read of seed.reads) this.reads.set(read.key, { ...read, occurrences: [...read.occurrences] })
    for (const change of seed.changes)
      this.changes.set(change.key, {
        ...change,
        originalPaths: [...change.originalPaths],
        operations: [...change.operations],
        patches: [...change.patches]
      })
    this.readOperations = seed.readOperations
    this.searchOperations = seed.searchOperations
    this.patchAttempts = seed.patchAttempts
    this.failedPatchAttempts = seed.failedPatchAttempts
  }

  private addRead(context: EvidenceContext, status: EventStatus, args: ReadInput['args'], command?: string) {
    const id = context.operationId ?? context.callId ?? String(context.sequence)
    const i = this.inputs.length
    this.inputs.push({ id, cwd: context.cwd, args, command })
    this.sources.push({ context, status })
    if (context.callId && !command) {
      const indices = this.byCall.get(context.callId) ?? []
      indices.push(i)
      this.byCall.set(context.callId, indices)
    }
  }

  addToolCall(name: string, input: unknown, context: EvidenceContext) {
    const leaf = toolLeafName(name)
    if (READ_TOOL_NAMES.has(leaf)) {
      this.readOperations++
      this.addRead(
        context,
        'pending',
        structuredPaths(input).map((path) => [path, false])
      )
    } else if (SEARCH_TOOL_NAMES.has(leaf)) this.searchOperations++
  }

  applyCallStatus(callId: string, status: EventStatus) {
    for (const i of this.byCall.get(callId) ?? []) this.sources[i].status = status
  }

  markUnsettled(status: 'unknown' | 'interrupted') {
    for (const source of this.sources)
      if (source.status === 'pending' || source.status === 'running') source.status = status
  }

  addProcesses(processes: ProcessRun[]) {
    for (const process of processes) {
      for (const command of process.analysis?.commands ?? []) {
        if (isSearchCommandName(command.normalizedName)) {
          this.searchOperations++
          continue
        }
        if (!isReadCommandName(command.normalizedName)) continue
        this.readOperations++
        const context = {
          sequence: process.sequence,
          timestamp: process.timestamp,
          callId: process.callId,
          cwd: process.cwd,
          sourceRefs: process.sourceRefs,
          operationId: command.id
        }
        const dialect = process.analysis?.dialect ?? 'generic'
        const expand = process.executionMode !== 'argv' && (dialect === 'bash' || dialect === 'generic')
        const tokens = tokenizeCommand(command.raw, dialect)
        const index = Math.max(
          0,
          tokens.findIndex((t) => normalizeCommandName(t.value) === command.normalizedName)
        )
        this.addRead(
          context,
          process.status,
          tokens
            .slice(index + 1)
            .map((t) => [t.value, expand && !t.dynamic && !t.quoted && t.raw === t.value]),
          command.normalizedName
        )
      }
    }
  }

  addPatchApplyEnd(changes: unknown, success: boolean, context: EvidenceContext) {
    this.patchAttempts++
    if (!success || !isObject(changes)) {
      this.failedPatchAttempts++
      return
    }
    for (const [pathValue, rawChange] of Object.entries(changes)) {
      const raw = asObject(rawChange)
      const type = asString(raw?.type)?.toLowerCase() ?? 'update'
      const movePath = asString(raw?.move_path) ?? asString(raw?.movePath)
      const target = normalizedPath(movePath ?? pathValue, context.cwd)
      if (!target) continue
      const old = movePath ? normalizedPath(pathValue, context.cwd) : undefined
      const operation: FileChangeOperation = movePath ? 'move' : operationFromPatchType(type)
      const diff = asString(raw?.unified_diff) ?? asString(raw?.unifiedDiff)
      const patchId = `patch-${context.sequence}-${this.patchOrdinal++}`
      const analysis = this.analyzePatch({ operation, path: target.path, oldPath: old?.path, diff })
      const change = this.changes.get(target.key) ?? {
        key: target.key,
        path: target.path,
        originalPaths: [],
        operations: [],
        patches: [],
        additions: 0,
        deletions: 0
      }
      for (const original of [cleanPath(pathValue), cleanPath(movePath ?? '')])
        if (original && !change.originalPaths.includes(original)) change.originalPaths.push(original)
      if (!change.operations.includes(operation)) change.operations.push(operation)
      const patch: FilePatch = {
        id: patchId,
        sequence: context.sequence,
        timestamp: context.timestamp,
        callId: context.callId,
        operation,
        path: target.path,
        oldPath: old?.path,
        diff,
        diffMode: analysis.mode,
        additions: analysis.additions,
        deletions: analysis.deletions,
        sourceRef: context.sourceRefs[0]
      }
      change.patches.push(patch)
      change.additions += analysis.additions
      change.deletions += analysis.deletions
      this.changes.set(target.key, change)
    }
  }

  result(): FileAudit {
    if (this.inputs.length) {
      const groups = auditTask()<Group[]>({ reads: this.inputs })
      for (const { key, path, indices } of groups) {
        const read = this.reads.get(key) ?? { key, path, count: 0, occurrences: [] }
        for (const i of indices) {
          const { context, status } = this.sources[i]
          read.occurrences.push({
            id: 'read-' + this.inputs[i].id + '-' + key,
            sequence: context.sequence,
            timestamp: context.timestamp,
            callId: context.callId,
            status,
            sourceRef: context.sourceRefs[0]
          })
        }
        read.count = read.occurrences.length
        this.reads.set(key, read)
      }
      this.inputs = []
      this.sources = []
      this.byCall.clear()
    }
    return {
      reads: [...this.reads.values()]
        .map((read) => ({
          ...read,
          occurrences: read.occurrences.sort((left, right) => left.sequence - right.sequence)
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
      changes: [...this.changes.values()]
        .map((change) => ({
          ...change,
          patches: change.patches.sort((left, right) => left.sequence - right.sequence)
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
      readOperations: this.readOperations,
      searchOperations: this.searchOperations,
      patchAttempts: this.patchAttempts,
      failedPatchAttempts: this.failedPatchAttempts
    }
  }
}
