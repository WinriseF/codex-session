import { scanSessionCompression } from './archive/scan.js'
import { defaults, presetPlan } from './archive/rules.js'
import { prepare, type CachedEdit, type Edits } from './archive/export.js'
import { compareAudit, compareMedia } from './archive/validation.js'
import type { PriceCatalog } from './api-cost.js'

import { createTimeline, SessionError, type Options, type Input, type TimelineAnalysis } from '../index.js'
import { describe } from '../compression.js'
import { limit } from '../wasm.js'
import { detailChunks, needsBody } from './stream.js'
import { visitJsonlFile } from './jsonl-reader.js'
import { projectDetailRecord } from './projection.js'
import type { RecordEnvelope } from './record-utils.js'
import { parseCodexSession } from './parser.js'
import { openSessionFile } from './archive/gzip.js'
import { FileEvidenceCollector } from './file-evidence.js'
import { createPatchAnalyzer } from './patch-analysis.js'
import { isAuditCommand } from './command-semantics.js'
import { decodeExecSource } from '../exec.js'

export type * from './types.js'
export { decodeExecSource }
export * from './api-cost.js'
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
  shell?: boolean
  shellBaseUrl?: string
  maxDecodedBytes?: number
}

// The opt-in detail path keeps a seekable decoded source for later inspection.
// It is deliberately separate from the low-memory resident timeline.
export async function parseDetail(file: File, options: DetailOptions = {}) {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  const snapshot = await openSessionFile(file, signal, options.maxDecodedBytes)
  const db = await createTimeline()
  const analysis = await db
    .analyze(snapshot, { signal, onProgress, maxDiagnostics: 1024 })
    .finally(() => db.dispose())
  const records: RecordEnvelope[] = []
  await visitJsonlFile(
    snapshot,
    (e) => {
      if (e.record) e.record = projectDetailRecord(e.record)
      records.push(e)
    },
    undefined,
    signal,
    needsBody
  )
  return { snapshot, ...(await finishDetail(records, analysis, options, file)) }
}

// One-shot version for multi-GiB sources. The caller retains the original
// content separately if it wants to open a message at a returned position.
export async function analyzeDetail(
  input: Input,
  options: DetailOptions & { name?: string; lastModified?: number; maxRecordBytes?: number } = {}
) {
  const records: RecordEnvelope[] = []
  const { signal, onProgress } = options
  const source = describe(input)
  const maxDecodedBytes = Math.min(
    limit(options.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    limit(source.maxDecodedBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  )
  let size = 0
  const db = await createTimeline()
  const analysis = await db
    .analyze(
      detailChunks(
        { ...source, maxDecodedBytes },
        records,
        (n) => (size = n),
        signal,
        options.maxRecordBytes
      ),
      {
        signal,
        onProgress,
        maxDiagnostics: 1024
      }
    )
    .finally(() => db.dispose())
  const file = source.input instanceof File ? source.input : undefined
  return finishDetail(records, analysis, options, {
    name: options.name ?? file?.name ?? '',
    lastModified: options.lastModified ?? file?.lastModified ?? 0,
    size
  })
}

async function finishDetail(
  records: RecordEnvelope[],
  analysis: TimelineAnalysis,
  options: DetailOptions,
  file: { name: string; size: number; lastModified: number }
) {
  const { signal } = options
  if (records.length !== analysis.summary.recordCount) throw new SessionError('INPUT_READ')
  const patch = await createPatchAnalyzer()
  const result = parseCodexSession(
    {
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      lineCount: analysis.summary.lineCount
    },
    records,
    analysis,
    patch
  )
  records.length = 0
  if (options.shell !== false && result.processes.length) {
    await analyzeShellProcesses(result.processes, options.shellBaseUrl, signal)
    const files = new FileEvidenceCollector(patch, result.fileAudit)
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
    coverage: {
      truncatedFields: analysis.truncatedFields,
      opaqueExecs: analysis.opaqueExecs,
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
  const { signal, catalog } = options
  const { result: before, snapshot } = await parseDetail(file, options)
  const scan = await scanSessionCompression(snapshot, undefined, signal)
  const selection = options.edits ?? 'audit'
  const edits =
    typeof selection === 'string'
      ? { plan: presetPlan(scan.rows, selection), keep: new Map<number, number[]>(), options: defaults }
      : selection
  const cache = new Map<number, CachedEdit>()
  const prepared = await prepare(snapshot, scan, edits, cache, signal)
  const output = new File([prepared.blob], snapshot.name, { lastModified: snapshot.lastModified })
  const { result: after } = await parseDetail(output, options)
  const checks = await compareAudit(before, snapshot, after, output, signal, catalog)
  checks.push(await compareMedia(snapshot, scan.rows, edits, cache, signal ?? new AbortController().signal))
  return { ...prepared, checks, equal: checks.every((c) => c.equal) }
}
