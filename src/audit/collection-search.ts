import { visibleMessage } from './conversation.js'
import type { FileAudit } from './types.js'
import { decodeInput, inspectTrace } from '../index.js'
import { analyzeDetail } from './index.js'
import { versionOf } from './collection.js'
export type SearchMode = 'messages' | 'tools' | 'files' | 'identity'
export type SearchRequest = { file: File; query: string; mode: Exclude<SearchMode, 'identity'> }
export type SearchResult = { lines: number[]; count: number; skipped: number }
type Row = { line: number; text: Uint8Array }
type Index = { bytes: number; skipped: number; rows: Row[] }
type PathIndex = { bytes: number; skipped: number; paths: Array<{ names: string[]; lines: number[] }> }
const MiB = 1024 ** 2
const encoder = new TextEncoder()
const normalize = (s: string) => s.replaceAll('\\', '/').toLowerCase()

// Each cache is local to a single directory Worker. Account for normalized
// UTF-8 data and per-row overhead. Never return results from a partial index.
export class SearchCache {
  private entries = new Map<string, Index | PathIndex>()
  private used = 0
  constructor(readonly budget = 256 * MiB) {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Invalid search budget')
  }
  clear() {
    this.entries.clear()
    this.used = 0
  }
  /** @internal */
  get(key: string) {
    const item = this.entries.get(key)
    if (item) {
      this.entries.delete(key)
      this.entries.set(key, item)
    }
    return item
  }
  /** @internal */
  put(key: string, value: Index | PathIndex) {
    if (value.bytes > this.budget) return
    this.remove(key)
    while (this.used + value.bytes > this.budget) this.remove(this.entries.keys().next().value!)
    this.entries.set(key, value)
    this.used += value.bytes
  }
  private remove(key: string) {
    this.used -= this.entries.get(key)?.bytes ?? 0
    this.entries.delete(key)
  }
  prune(versions: Set<string>) {
    for (const key of this.entries.keys())
      if (!versions.has(key.slice(key.indexOf(':') + 1))) this.remove(key)
  }
}

function add(result: SearchResult, line: number) {
  result.count++
  if (result.lines.length < 20) result.lines.push(line)
}

function pathIndex(audit: FileAudit, skipped: number): PathIndex {
  const paths: PathIndex['paths'] = []
  let bytes = 128
  function store(names: string[], occurrences: { sourceRef?: { line: number } }[]) {
    const lines = occurrences.flatMap((o) => (o.sourceRef ? [o.sourceRef.line] : []))
    bytes += 160 + lines.length * 8 + names.reduce((n, s) => n + 2 * s.length + 48, 0)
    paths.push({ names: names.map(normalize), lines })
  }
  for (const read of audit.reads) store([read.path], read.occurrences)
  for (const change of audit.changes) store([change.path, ...change.originalPaths], change.patches)
  return { bytes, skipped, paths }
}

function lookup(index: Index | PathIndex, query: string): SearchResult {
  const result: SearchResult = { lines: [], count: 0, skipped: index.skipped }
  if ('paths' in index) {
    const needle = normalize(query)
    const matches = new Set<number>()
    for (const { names, lines } of index.paths)
      if (names.some((name) => name.includes(needle))) for (const line of lines) matches.add(line)
    return {
      count: matches.size,
      lines: [...matches].sort((a, b) => a - b).slice(0, 20),
      skipped: index.skipped
    }
  }
  const needle = encoder.encode(query.toLowerCase())
  for (const { line, text } of index.rows) if (contains(text, needle)) add(result, line)
  return result
}

// UTF-8 preserves substring boundaries. Jump to candidate bytes in native code
// instead of decoding large tool outputs into JS strings on every keystroke.
function contains(text: Uint8Array, needle: Uint8Array) {
  if (!needle.length) return true
  if (needle.length === 1) return text.includes(needle[0])
  let comparisons = 0
  for (
    let i = text.indexOf(needle[0]);
    i >= 0 && i + needle.length <= text.length;
    i = text.indexOf(needle[0], i + 1)
  ) {
    let j = 1
    while (j < needle.length && needle[j] === text[i + j]) j++
    // Bound the work for repeated prefixes in generated tool output.
    comparisons += j
    if (comparisons > text.length * 2) {
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      return decoder.decode(text).includes(decoder.decode(needle))
    }
    if (j === needle.length) return true
  }
  return false
}

function collector(budget: number) {
  let index: Index | undefined = { bytes: 128, rows: [], skipped: 0 }
  return {
    push(line: number, lower: string) {
      if (!index) return
      const text = encoder.encode(lower)
      index.bytes += text.byteLength + 160
      if (index.bytes > budget) index = undefined
      else index.rows.push({ line, text })
    },
    finish(skipped: number) {
      if (index) index.skipped = skipped
      return index
    }
  }
}

// Pass the very same stream to the SDK. A compacted history can be hundreds
// of MiB. Keep only bounded candidates, and never retain a decoder page.
async function* visitLines(
  chunks: AsyncIterable<Uint8Array>,
  messages: boolean,
  visit: (line: number, body: string | undefined) => void
) {
  const decoder = new TextDecoder()
  let line = 0,
    bytes = 0,
    text = '',
    discard = false,
    checked = false
  function finish() {
    visit(++line, discard ? undefined : text)
    text = ''
    bytes = 0
    discard = false
    checked = false
  }
  for await (const chunk of chunks) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? chunk.length : end)
      bytes += part.length
      if (!discard) {
        if (bytes > (messages ? 24 : 1) * MiB) discard = true
        else if (messages && !checked && bytes > MiB) {
          // Inspect the prefix once: repeatedly slicing the growing string
          // would flatten every multi-MiB history at every decoder page.
          checked = true
          const prefix = text.slice(0, 8192)
          const kind = /"type"\s*:\s*"([^"]+)"/.exec(prefix)?.[1]
          discard =
            kind === 'compacted' ||
            kind === 'world_state' ||
            (prefix.length >= 8192 && !prefix.includes('message'))
        }
        if (discard) {
          decoder.decode()
          text = ''
        } else text += decoder.decode(part, { stream: end < 0 })
      }
      if (end < 0) break
      finish()
      start = end + 1
    }
    yield chunk
  }
  if (bytes) {
    text += decoder.decode()
    finish()
  }
}

async function searchToolRows(
  chunks: AsyncIterable<Uint8Array>,
  query: string,
  store?: ReturnType<typeof collector>
): Promise<SearchResult> {
  const result: SearchResult = { lines: [], count: 0, skipped: 0 }
  const needle = query.toLowerCase()
  function visit(line: number, text?: string) {
    if (text === undefined) {
      result.skipped++
      return
    }
    if (!/_(?:call|output|end)"|"error"/.test(text)) return
    try {
      const { type, payload: p } = JSON.parse(text)
      const kind = p?.type
      let body: unknown
      if (type === 'response_item' && /_call$/.test(kind)) body = [p.name, p.arguments, p.input, p.action]
      else if (type === 'response_item' && /_output$/.test(kind)) body = p.output ?? p.result
      else if (type === 'event_msg' && (kind === 'error' || /_end$/.test(kind))) body = p
      if (body != null) {
        const lower = (typeof body === 'string' ? body : JSON.stringify(body)).toLowerCase()
        if (lower.includes(needle)) add(result, line)
        store?.push(line, lower)
      }
    } catch {
      result.skipped++
    }
  }
  for await (const _ of visitLines(chunks, false, visit)) {
    /* consume */
  }
  return result
}

export async function searchFile(
  { file, query, mode }: SearchRequest,
  { cache, key = file.name, signal }: { cache?: SearchCache; key?: string; signal?: AbortSignal } = {}
): Promise<SearchResult> {
  signal?.throwIfAborted()
  const id = mode + ':' + versionOf(key, file)
  const hit = cache?.get(id)
  if (hit) return lookup(hit, query)
  if (mode === 'files') {
    const { result, coverage } = await analyzeDetail(file, {
      signal,
      maxDecodedBytes: 8 * 1024 ** 3,
      maxRecordBytes: 512 * 1024 ** 2
    })
    const index = pathIndex(result.fileAudit, coverage.truncatedFields)
    cache?.put(id, index)
    return lookup(index, query)
  }
  const store = cache && collector(cache.budget)
  if (mode === 'tools') {
    const result = await searchToolRows(decodeInput(file, { signal }), query, store)
    const index = store?.finish(result.skipped)
    if (index) cache?.put(id, index)
    return result
  }
  if (store) {
    const stream = visitLines(decodeInput(file, { signal }), true, (line, text) => {
      if (!text?.includes('message')) return
      try {
        const body = visibleMessage(text)?.text
        if (body) store.push(line, body.toLowerCase())
      } catch {
        /* The SDK reports invalid records. */
      }
    })
    // Validate physical lines against the authoritative reader, including
    // messages with inline media. Fall back on truncation or any missing row.
    const report = await inspectTrace(stream, { query: '', maxMatches: 100000, signal })
    const index = store.finish(report.invalidRecords + report.truncatedRecords)
    if (
      index &&
      !report.truncatedRecords &&
      report.matchingMessages === report.messages.length &&
      index.rows.length === report.matchingMessages &&
      report.messages.every(({ source }, i) => source.line === index.rows[i].line)
    ) {
      cache?.put(id, index)
      return lookup(index, query)
    }
  }
  const result = await inspectTrace(file, { query, maxMatches: 20, signal })
  return {
    lines: result.messages.map((m) => m.source.line),
    count: result.matchingMessages,
    skipped: result.invalidRecords + result.truncatedRecords
  }
}

export function searchTools(chunks: AsyncIterable<Uint8Array>, query: string) {
  return searchToolRows(chunks, query)
}
