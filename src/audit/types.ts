// Adapted from the MIT reference. See vendor/README.md.
import type * as Native from '../contracts.js'
export type {
  SessionMetadata,
  EventStatus,
  ShellDialect,
  ParsedCommand,
  ShellAnalysis,
  TokenUsageNumbers,
  ToolActivityOrigin,
  ToolCategoryMetrics,
  TurnPerformance,
  SessionCompressionRuleId,
  SessionCompressionRuleStat,
  ArchiveMedia,
  SessionCompressionReport
} from '../contracts.js'

// The WASM models use row numbers in place of object references. The SDK
// restores shared objects and maps absent values to optional properties.
type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>
type WithSource<T> = Omit<T, 'sourceRef'> & { sourceRef?: SourceRef }
type OptionalMetrics<T> = {
  [K in keyof T as null extends T[K] ? never : K]: T[K]
} & {
  [K in keyof T as null extends T[K] ? K : never]?: NonNullable<T[K]>
}

export type SourceRef = {
  line: number
  byteStart: number
  byteEnd: number
}

export type SessionSource = {
  name: string
  size: number
  lastModified: number
  recordCount: number
  lineCount: number
}

export type DiagnosticSeverity = Native.ParseDiagnostic['severity']
export type ParseDiagnostic = WithSource<Native.ParseDiagnostic>
export type ShellParseStatus = Native.ShellAnalysis['status']
export type CommandConfidence = Native.ParsedCommand['confidence']
export type CommandCategory = Native.ParsedCommand['category']

export type ProcessRun = Optional<
  OptionalMetrics<Omit<Native.ProcessRun, 'sourceRefs'>>,
  'callId' | 'toolName' | 'executionMode'
> & {
  sourceRefs: SourceRef[]
  analysis?: Native.ShellAnalysis
}
export type FileReadOccurrence = WithSource<Native.FileReadOccurrence>
export type FileRead = Omit<Native.FileRead, 'occurrences'> & { occurrences: FileReadOccurrence[] }
export type FileChangeOperation = Native.FilePatch['operation']
export type FilePatch = WithSource<Native.FilePatch>
export type FileChange = Omit<Native.FileChange, 'patches'> & { patches: FilePatch[] }
export type FileAudit = Omit<Native.FileAudit, 'reads' | 'changes'> & {
  reads: FileRead[]
  changes: FileChange[]
}

export type TokenUsageSample = OptionalMetrics<Omit<Native.TokenUsageSample, 'sourceRef'>> & {
  sourceRef: SourceRef
}
export type SessionTokenUsage = Optional<Native.SessionTokenUsage, 'complete'> & {
  samples: TokenUsageSample[]
}
export type MetricSource = NonNullable<Native.TurnPerformance['durationSource']>
export type ToolActivityCategory = Native.ToolActivity['category']
export type ToolActivity = Omit<Native.ToolActivity, 'sourceRefs'> & { sourceRefs: SourceRef[] }
export type RequestActivity = Omit<Native.RequestActivity, 'sourceRef' | 'toolCallIds' | 'spanMs'> & {
  sourceRef: SourceRef
  toolCallIds: string[]
  spanMs?: number
}
export type SessionActivityMetrics = OptionalMetrics<Native.TimelineActivity>
export type SessionActivity = {
  requests: RequestActivity[]
  tools: ToolActivity[]
  categories: Native.ToolCategoryMetrics[]
  metrics: SessionActivityMetrics
}

export type SessionPerformance = { turns: Native.TurnPerformance[] }
export type PerformanceMetrics = OptionalMetrics<Native.TimelinePerformance>
export type TraceKind = Native.TraceEvent['kind']
export type TraceEvent = Omit<Native.TraceEvent, 'refs' | 'tool' | 'step' | 'stored'> & {
  refs: SourceRef[]
  tool?: ToolActivity
  /** Static input for a helper defined in a different source record. */
  resolvedInput?: unknown
  step?: RequestActivity
}

export type SessionParseResult = {
  trajectory: TraceEvent[]
  source: SessionSource
  meta: Native.SessionMetadata
  processes: ProcessRun[]
  fileAudit: FileAudit
  tokenUsage: SessionTokenUsage
  activity: SessionActivity
  performance: SessionPerformance
  diagnostics: ParseDiagnostic[]
}

export type SessionCompressionScan = {
  /** Version of the immutable decoded input. Preserve when cloning a scan. */
  sourceFingerprint: string
  rows: SessionCompressionRecord[]
  turnCount: number
  invalidRecords: number
  rules: Native.SessionCompressionRuleStat[]
}

export type SessionCompressionSelection = {
  ruleId: Native.SessionCompressionRuleId
  sequence: number
}

export type SessionCompressionRecordKind = Native.ArchiveRow['kind']
export type SessionCompressionRecord = Omit<Native.ArchiveRow, 'detail' | 'pair'> & {
  ref: SourceRef
  end: number
  line: number
  mirrorOf?: number
  detail?: string
}
