export type Input = Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>
// Node-only TypeScript projects may not declare the WebAssembly namespace.
type CompiledModule = typeof globalThis extends { WebAssembly: { Module: { prototype: infer M } } }
  ? M
  : never
export type WasmSource = URL | Uint8Array<ArrayBuffer> | ArrayBuffer | CompiledModule

export interface Options {
  sourceId?: string
  signal?: AbortSignal
  onProgress?: (bytesRead: number) => void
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
  }
  diagnostics: {
    count: number
    samples: { code: string; sourceRef: Location }[]
  }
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

export type ErrorCode =
  | 'WASM_INIT'
  | 'WASM_RUNTIME'
  | 'INPUT_READ'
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
  summarize(input: Input, options?: Options): Promise<Summary>
  scan(input: Input, options?: Options): AsyncGenerator<Batch>
  dispose(): void
}

// A factory opens its input only when there is room in the batch.
export type SessionInput = Input | ((signal: AbortSignal) => Input)

export interface ManyOptions extends Pick<Options, 'signal' | 'maxSamples' | 'maxDiagnostics'> {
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
