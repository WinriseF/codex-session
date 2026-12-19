import { auditEngine } from './core.js'
import { createScheduler, pump } from '../input.js'
import { SessionError, type Input } from '../types.js'
import { analyzeDetail } from './index.js'
import { versionOf } from './collection.js'
export type SearchMode = 'messages' | 'tools' | 'files' | 'identity'
export type SearchRequest = { file: File; query: string; mode: Exclude<SearchMode, 'identity'> }
export type SearchResult = { lines: number[]; count: number; skipped: number }

// The directory Worker owns one optional index. Dropping the engine also
// releases its WASM high-water mark. In-flight operations complete on their
// original instance and cannot repopulate a cleared index.
export class SearchCache {
  private active?: ReturnType<typeof auditEngine>
  constructor(readonly budget = 256 * 1024 ** 2) {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Invalid search budget')
  }
  /** @internal */
  reader() {
    return (this.active ??= auditEngine())
  }
  /** @internal */
  get(key: string, query = '') {
    return this.active?.audit<SearchResult | null>({ lookup: [key, query] }) ?? undefined
  }
  clear() {
    this.active = undefined
  }
  prune(versions: Set<string>) {
    if (!versions.size) this.clear()
    else this.active?.audit({ prune: [...versions] })
  }
}

// Retain the original public property order for serialized reports.
function ordered(mode: SearchRequest['mode'], result: SearchResult) {
  const { count, lines, skipped } = result
  return mode === 'files' ? { count, lines, skipped } : result
}

async function search(
  input: Input,
  mode: SearchRequest['mode'],
  query: string,
  id: string,
  cache?: SearchCache,
  signal: AbortSignal = new AbortController().signal
): Promise<SearchResult> {
  signal.throwIfAborted()
  const hit = cache?.get(id, query)
  if (hit) return ordered(mode, hit)
  const reader = cache?.reader() ?? auditEngine()
  const run = reader.audit
  const token = run<number>({ gather: [mode, id, query, cache?.budget ?? 0] })
  let skipped = 0
  try {
    if (mode === 'files') {
      const { result, coverage } = await analyzeDetail(input, {
        signal,
        maxDecodedBytes: 8 * 1024 ** 3,
        maxRecordBytes: 512 * 1024 ** 2
      })
      skipped = coverage.truncatedFields
      const paths: [string[], number[]][] = []
      function send() {
        if (paths.length) run({ paths: [token, paths] })
        paths.length = 0
      }
      function record(names: string[], rows: { sourceRef?: { line: number } }[]) {
        paths.push([names, rows.flatMap((r) => (r.sourceRef ? [r.sourceRef.line] : []))])
        if (paths.length === 512) send()
      }
      for (const row of result.fileAudit.reads) record([row.path], row.occurrences)
      for (const row of result.fileAudit.changes) record([row.path, ...row.originalPaths], row.patches)
      send()
    } else {
      let discard = false
      function feed(bytes?: Uint8Array): undefined {
        if (!bytes) return
        if (discard) {
          const lf = bytes.indexOf(10)
          if (lf < 0) return
          bytes = bytes.subarray(lf)
        }
        discard = reader.directoryPage(token, bytes)
      }
      for await (const _ of pump(input, signal, { capacity: reader.capacity, feed }, createScheduler()))
        throw new SessionError('WASM_RUNTIME')
    }
    return ordered(mode, run<SearchResult>({ finishGather: [token, skipped] }))
  } catch (error) {
    run({ cancelGather: token })
    throw error
  }
}

export function searchFile(
  { file, query, mode }: SearchRequest,
  { cache, key = file.name, signal }: { cache?: SearchCache; key?: string; signal?: AbortSignal } = {}
) {
  return search(file, mode, query, mode + ':' + versionOf(key, file), cache, signal)
}
export function searchTools(chunks: AsyncIterable<Uint8Array>, query: string) {
  return search(chunks, 'tools', query, '')
}
