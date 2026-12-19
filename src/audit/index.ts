import { scanSessionCompression } from './archive/scan.js'
import { defaults, presetPlan } from './archive/rules.js'
import { prepare, readRow, type CachedEdit, type Edits } from './archive/export.js'
import { compareAudit, compareMedia } from './archive/validation.js'
import { commandStats } from './metrics.js'
import { estimateApiCost, type PriceCatalog } from './api-cost.js'

import { openTimeline } from '../timeline.js'
import { SessionError, type Options, type Input, type TimelineAnalysis } from '../index.js'
import { describe } from '../compression.js'
import { limit, type DetailJob } from '../wasm.js'
import { processRecord } from './archive/transform.js'
import type { SessionParseResult, SessionCompressionRecord } from './types.js'
import { detailCollector } from './projection.js'
import { detailSink } from './stream.js'
import type { RecordEnvelope } from './record-utils.js'
import { parseCodexSession } from './parser.js'
import { FileEvidenceCollector } from './file-evidence.js'
import { isAuditCommand } from './command-semantics.js'
import { ExecDecoder } from '../exec.js'
import { literalCalls } from './core.js'

export type * from './types.js'
export function decodeExecSource(source: string, outerCallId: string) {
  return new ExecDecoder(true, literalCalls).decode(source, outerCallId)
}
export * from './api-cost.js'
export * from './conversation.js'
export * from './collection-search.js'
export * from './source-reader.js'
export * from './usage.js'
export * from './patch-analysis.js'
export * from './command-semantics.js'
export * from './trajectory-reader.js'
export * from './session-compression.js'
export * from './archive/rules.js'
export * from './archive/export.js'
export * from './archive/validation.js'
export * from './archive/gzip.js'
export { processRecord, withoutInlineMedia } from './archive/transform.js'
export * from './archive/records.js'
export async function analyzeShellProcesses(
  ...args: Parameters<typeof import('./shell-analysis.js').analyzeShellProcesses>
) {
  const shell = await import('./shell-analysis.js')
  return shell.analyzeShellProcesses(...args)
}

export interface DetailOptions extends Pick<Options, 'signal' | 'onProgress'> {
  catalog?: PriceCatalog
  shell?: boolean
  shellBaseUrl?: string
  maxDecodedBytes?: number
}

// The opt-in detail path keeps a seekable decoded source for later inspection.
// It is deliberately separate from the low-memory resident timeline.
export async function parseDetail(file: File, options: DetailOptions = {}) {
  const parts: Blob[] = []
  const detail = await readDetail(
    file,
    {
      ...options,
      maxDecodedBytes: options.maxDecodedBytes ?? 8 * 1024 ** 3,
      maxRecordBytes: 512 * 1024 ** 2
    },
    parts
  )
  const plain = describe(file).compression === 'none'
  const snapshot = new File(parts, plain ? file.name : file.name.replace(/\.(gz|zst)$/i, ''), {
    lastModified: file.lastModified,
    type: plain ? file.type : 'application/x-ndjson'
  })
  return { snapshot, ...detail }
}

type StreamOptions = DetailOptions & { name?: string; lastModified?: number; maxRecordBytes?: number }

// One-shot version for multi-GiB sources. No decoded snapshot is retained.
export function analyzeDetail(input: Input, options: StreamOptions = {}) {
  return readDetail(input, options)
}

async function readDetail(input: Input, options: StreamOptions, parts?: Blob[]) {
  const records: RecordEnvelope[] = []
  const { signal, onProgress } = options
  const source = describe(input)
  const maxDecodedBytes = Math.min(
    limit(options.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  )
  const { visit, memo } = detailCollector(records)
  const sink = detailSink(visit, options.maxRecordBytes, parts)
  const job: DetailJob = {
    consume: sink.consume,
    execAt: (sequence) => memo.get(sequence),
    sessionAt: (sequence) =>
      (records[sequence - 1].record?.payload as { parsed?: { sessionId?: string } })?.parsed?.sessionId,
    recordTiming(sequence, ms) {
      records[sequence - 1].toolDurationMs = ms
    }
  }
  const db = await openTimeline({}, job)
  const analysis = await db
    .analyze({ ...source, maxDecodedBytes }, { signal, onProgress, maxDiagnostics: 1024 })
    .finally(() => {
      sink.release()
      db.dispose()
    })
  const size = analysis.sizeBytes
  const file = source.input instanceof File ? source.input : undefined
  if (!job.completed) throw new SessionError('WASM_RUNTIME')
  return finishDetail(records, analysis, options, memo, job.completed, {
    name: options.name ?? file?.name ?? '',
    lastModified: options.lastModified ?? file?.lastModified ?? 0,
    size
  })
}

async function finishDetail(
  records: RecordEnvelope[],
  analysis: TimelineAnalysis,
  options: DetailOptions,
  memo: Parameters<typeof parseCodexSession>[3],
  task: Parameters<typeof parseCodexSession>[4],
  file: { name: string; size: number; lastModified: number }
) {
  const { signal } = options
  if (records.length !== analysis.summary.recordCount) throw new SessionError('INPUT_READ')
  const inferredModels = new Map<number, string>()
  const result = parseCodexSession(
    {
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      lineCount: analysis.summary.lineCount
    },
    records,
    analysis,
    memo,
    task,
    inferredModels
  )
  records.length = 0
  if (options.shell !== false && result.processes.length) {
    await analyzeShellProcesses(result.processes, options.shellBaseUrl, signal)
    const files = new FileEvidenceCollector(result.fileAudit)
    files.addProcesses(result.processes)
    result.fileAudit = files.result()
    for (const p of result.processes)
      if (p.analysis) p.analysis.commands = p.analysis.commands.filter(isAuditCommand)
    result.processes = result.processes.filter((p) => p.analysis?.commands.length)
    let shellDiagnostics = 0
    for (const process of result.processes) {
      if (!process.analysis || process.analysis.status === 'complete') continue
      if (shellDiagnostics++ >= 20) continue
      result.diagnostics.push({
        id: `diagnostic-shell-${process.id}`,
        severity:
          process.analysis.status === 'opaque' || process.analysis.structuralIssue ? 'warning' : 'info',
        code:
          process.analysis.status === 'opaque'
            ? 'SHELL_PARSE_OPAQUE'
            : process.analysis.structuralIssue
              ? 'SHELL_STRUCTURE_ERROR'
              : 'SHELL_PARSE_FALLBACK',
        message: process.analysis.notes.join('；') || 'Shell 脚本只能部分解析',
        sourceRef: process.sourceRefs[0],
        processId: process.id
      })
    }
    if (shellDiagnostics > 20)
      result.diagnostics.push({
        id: 'diagnostic-shell-overflow',
        severity: 'info',
        code: 'SHELL_DIAGNOSTIC_SUMMARY',
        message: `另有 ${shellDiagnostics - 20} 个 Shell 批次只能部分解析`
      })
  }
  signal?.throwIfAborted()
  return {
    result,
    inferredModels,
    performanceMetrics: {
      ...analysis.performance,
      firstResponseAverageMs: analysis.performance.firstResponseAverageMs ?? undefined,
      firstResponseP50Ms: analysis.performance.firstResponseP50Ms ?? undefined,
      firstResponseP95Ms: analysis.performance.firstResponseP95Ms ?? undefined,
      averageTurnDurationMs: analysis.performance.averageTurnDurationMs ?? undefined,
      outputTokensPerSecond: analysis.performance.outputTokensPerSecond ?? undefined
    },
    commandStats: commandStats(result.processes),
    cost: options.catalog
      ? estimateApiCost(
          result.tokenUsage,
          options.catalog,
          result.meta.models.length === 1 ? result.meta.model : undefined
        )
      : undefined,
    coverage: {
      truncatedFields: analysis.truncatedFields,
      opaqueExecs: analysis.opaqueExecs,
      partialExecs: analysis.partialExecs,
      unlinkedContinuations: analysis.unlinkedContinuations,
      unlinkedResults: analysis.unlinkedResults
    }
  }
}

// Semantic checks are separate from the byte-exact CSAR archive format.
// Expose differences even for intentionally destructive deep/custom plans.
export async function verifyCompaction(
  file: File,
  options: DetailOptions & { edits?: Edits | 'audit' | 'deep'; catalog?: PriceCatalog } = {}
) {
  const { signal } = options
  const { result: before, snapshot } = await parseDetail(file, options)
  const scan = await scanSessionCompression(snapshot, undefined, signal)
  const selection = options.edits ?? 'audit'
  const edits =
    typeof selection === 'string'
      ? { plan: presetPlan(scan.rows, selection), keep: new Map<number, number[]>(), options: defaults }
      : selection
  const cache = new Map<number, CachedEdit>()
  const prepared = await prepare(snapshot, scan, edits, cache, signal)
  const checks = await verifyPrepared(before, snapshot, prepared.blob, scan.rows, edits, cache, options)
  return { ...prepared, checks, equal: checks.every((c) => c.equal) }
}

export async function verifyPrepared(
  before: SessionParseResult,
  source: File,
  blob: Blob,
  rows: SessionCompressionRecord[],
  edits: Edits,
  cache: Map<number, CachedEdit>,
  options: DetailOptions = {}
) {
  const { signal, catalog } = options
  const output = new File([blob], source.name, { lastModified: source.lastModified })
  const { result: after } = await analyzeDetail(output, {
    ...options,
    maxDecodedBytes: options.maxDecodedBytes ?? 8 * 1024 ** 3,
    maxRecordBytes: 512 * 1024 ** 2
  })
  const checks = await compareAudit(before, source, after, output, signal, catalog)
  checks.push(await compareMedia(source, rows, edits, cache, signal ?? new AbortController().signal))
  return checks
}

export async function previewEdit(
  file: File,
  row: SessionCompressionRecord,
  edit?: CachedEdit,
  imageIndex?: number
) {
  const text = await readRow(file, row)
  const image =
    imageIndex !== undefined
      ? processRecord(JSON.parse(text), { previewIndex: imageIndex }).preview
      : undefined
  const format = (value: string) =>
    value.length < 100000 && row.kind !== 'invalid' ? JSON.stringify(JSON.parse(value), null, 2) : value
  const before = format(text)
  return { before, after: !edit ? before : edit.body ? format(await edit.body.text()) : undefined, image }
}
