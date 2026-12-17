export type RawInput = Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>
export type Input = RawInput | EncodedInput
export interface EncodedInput {
  input: RawInput
  compression: 'gzip' | 'zstd' | 'none'
  zstdWasm?: WasmSource
  maxDecodedBytes?: number
}
// Node-only TypeScript projects may not declare the WebAssembly namespace.
type CompiledModule = typeof globalThis extends { WebAssembly: { Module: { prototype: infer M } } }
  ? M
  : never
export type WasmSource = URL | Uint8Array<ArrayBuffer> | ArrayBuffer | CompiledModule

export interface Options {
  sourceId?: string
  signal?: AbortSignal
  onProgress?: (bytesRead: number) => void
  includeInspection?: boolean
  maxSamples?: number
  maxDiagnostics?: number
}

export interface Location {
  line: number
  sequence: number
  byteStart: number
  byteEnd: number
  lineEnd: number
}

export interface IndexRecord extends Location {
  type: string | null
  diagnostic?: 'JSONL_LINE_INVALID' | 'JSON_DEPTH_LIMIT' | 'JSON_FIELD_LIMIT'
}

export interface Batch {
  sourceId?: string
  records: IndexRecord[]
}

export interface Counts {
  input: number
  freshInput: number
  cachedInput: number
  cacheWriteInput: number
  output: number
  reasoningOutput: number
  visibleOutput: number
  total: number
}

export interface Step {
  sourceRef: Location
  responseRef: Location | null
  turnId: string | null
  model: string | null
  cwd: string | null
  timestamp: string | null
  usage: Counts
}

export interface Summary {
  sourceId?: string
  bytesRead: number
  lineCount: number
  recordCount: number
  recognizedRecords: number
  invalidRecords: number
  meta: {
    id: string | null
    cwd: string | null
    startedAt: string | null
    endedAt: string | null
    cliVersion: string | null
    gitBranch: string | null
    forkedFromId: string | null
    isSubagent: boolean
    models: string[]
    /** Order of first appearance in turn_context. Absent on older custom WASM builds. */
    turnModelIndices?: number[]
  }
  diagnostics: {
    count: number
    /** Counts all warnings, including those omitted by maxDiagnostics. */
    warningCount?: number
    samples: { code: string; severity?: 'info' | 'warning'; sourceRef: Location }[]
  }
  inspection?: Breakdown
  tokenUsage: {
    status: 'available' | 'missing' | 'invalid'
    scope: 'session' | 'possibly-inherited'
    complete: boolean
    total: Counts | null
    stepTotals: Counts
    totalSource: 'cumulative' | 'samples' | null
    totalRef: Location | null
    unallocatedTokens: number | null
    contextWindow: number | null
    steps: Step[]
  }
}

export interface RecordedDistribution {
  count: number
  averageMs: number | null
  p50Ms: number | null
  p95Ms: number | null
}
export type RecordBreakdown = Record<string, { records: number; bytes: number }>
export interface Inspection extends Omit<Summary, 'tokenUsage' | 'inspection'>, Breakdown {}
export interface Breakdown {
  inventory: {
    records: RecordBreakdown
    events: RecordBreakdown
    responses: RecordBreakdown
    completedItems: RecordBreakdown
  }
  recordedTiming: {
    terminalTurns: number
    missingTurnId: number
    firstResponse: RecordedDistribution
    duration: RecordedDistribution
  }
}

export type ErrorCode =
  | 'WASM_INIT'
  | 'WASM_RUNTIME'
  | 'INPUT_READ'
  | 'SOURCE_MISMATCH'
  | 'INVALID_ARCHIVE'
  | 'INVALID_IMAGE'
  | 'DECOMPRESSION_FAILED'
  | 'OFFSET_MISMATCH'
  | 'ABORTED'
  | 'ENGINE_BUSY'
  | 'DISPOSED'
  | 'RESOURCE_LIMIT'
  | 'UNSAFE_INTEGER'
  | 'NO_CODEX_RECORDS'

export class SessionError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code)
    this.name = 'SessionError'
  }
}

export interface Engine {
  inspect(input: Input, options?: Omit<Options, 'maxSamples' | 'includeInspection'>): Promise<Inspection>
  summarize(input: Input, options?: Options): Promise<Summary>
  scan(input: Input, options?: Omit<Options, 'includeInspection'>): AsyncGenerator<Batch>
  dispose(): void
}

// A factory opens its input only when there is room in the batch.
export type SessionInput = Input | ((signal: AbortSignal) => Input)

export interface ManyOptions extends Pick<
  Options,
  'signal' | 'maxSamples' | 'maxDiagnostics' | 'includeInspection'
> {
  wasm?: WasmSource
  concurrency?: 1 | 2
  onProgress?: (index: number, bytesRead: number) => void
}

export type SessionResult = { index: number; summary: Summary } | { index: number; error: SessionError }

/** One append-only source. Offsets refer to uncompressed JSONL bytes. */
export interface SessionTail {
  readonly bytesRead: number
  append(
    offset: number,
    input: Input,
    options?: Pick<Options, 'signal' | 'onProgress'>
  ): Promise<Summary | null>
  dispose(): void
}

export interface DatabaseSource {
  /** Stable file identity. Importing the same key replaces its previous summary. */
  sourceId: string
  input: SessionInput
  /** Original storage size, e.g. compressed bytes. Defaults to consumed bytes. */
  sizeBytes?: number
}

export interface DatabaseFilter {
  /** Exact cwd. */
  project?: string
  model?: string
  minBytes?: number
  /** Exclusive upper bound. */
  maxBytes?: number
}

export interface DatabaseMetrics {
  fileCount: number
  missingUsageCount: number
  incompleteCount: number
  stepCount: number
  stepTotals: Counts
  unallocatedTokens: number
  totalTokens: number | null
  storage: {
    totalBytes: number
    averageBytes: number | null
    medianBytes: number | null
    p95Bytes: number | null
    maxBytes: number | null
    top5Bytes: number
    top10Bytes: number
    largeCount: number
    largeBytes: number
    buckets: { count: number; bytes: number }[]
  }
}

export interface PageOptions {
  offset?: number
  limit?: number
}

export interface SessionDetail {
  sourceId: string
  sizeBytes: number
  stepCount: number
  offset: number
  summary: Omit<Summary, 'tokenUsage'> & { tokenUsage: Omit<Summary['tokenUsage'], 'steps'> }
  steps: Step[]
}

export interface SessionDatabase {
  /** Serial, atomic per file. Earlier successful imports survive a later failure. */
  import(
    sources: readonly DatabaseSource[],
    options?: Pick<ManyOptions, 'signal' | 'onProgress'>
  ): Promise<void>
  query(filter?: DatabaseFilter): DatabaseMetrics
  storageRanking(options?: DatabaseFilter & PageOptions): { sourceId: string; sizeBytes: number }[]
  sessionDetail(sourceId: string, options?: PageOptions): SessionDetail | null
  remove(sourceId: string): boolean
  clear(): void
  dispose(): void
}

export interface TraceReport {
  bytesRead: number
  recordCount: number
  invalidRecords: number
  truncatedRecords: number
  matchingMessages: number
  messages: { source: Location; role: 'user' | 'assistant' }[]
  files: {
    source: Location
    result: Location | null
    operation: 'read' | 'add' | 'update' | 'delete'
    path: string
  }[]
}
