import type * as Native from './contracts.js'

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

export interface Location extends Native.Location {}
export interface IndexRecord extends Native.IndexRecord {}

export interface Batch {
  sourceId?: string
  records: IndexRecord[]
}

export interface Counts extends Native.Counts {}
export interface Step extends Native.Step {}
// Custom, older engines can omit the context-order indices, warning
// count and severity. Source identity is always supplied by the host.
export interface Summary extends Omit<Native.Summary, 'meta' | 'diagnostics'> {
  sourceId?: string
  meta: Omit<Native.Metadata, 'turnModelIndices'> & {
    /** Order of first appearance in turn_context. Absent on older custom WASM builds. */
    turnModelIndices?: number[]
  }
  diagnostics: Omit<Native.Diagnostics, 'warningCount' | 'samples'> & {
    /** Counts all warnings, including those omitted by maxDiagnostics. */
    warningCount?: number
    samples: (Omit<Native.Diagnostic, 'severity'> & Partial<Pick<Native.Diagnostic, 'severity'>>)[]
  }
}

export interface RecordedDistribution extends Native.RecordedDistribution {}
export type RecordBreakdown = Native.Inventory['records']
export interface Inspection extends Omit<Summary, 'tokenUsage' | 'inspection'>, Breakdown {}
export interface Breakdown extends Native.Breakdown {}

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

export interface DatabaseMetrics extends Native.DatabaseMetrics {}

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

export interface TraceReport extends Native.TraceReport {}
