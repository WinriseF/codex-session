// Private ABI shared by scans, summaries and persistent instances.
import {
  SessionError,
  type ErrorCode,
  type IndexRecord,
  type Location,
  type Options,
  type Step,
  type Inspection,
  type TraceReport,
  type Summary,
  type WasmSource
} from './types.js'

const encoder = new TextEncoder()

type PageWriter = (len: number, first: number, last: number) => number

interface Binding {
  memory: WebAssembly.Memory
  capacity(): number
  begin(index: number, samples: number, diagnostics: number): number
  archive_v1?: PageWriter
  media_text_v1?(len: number): number
  media_page_v1?(len: number, first: number): number
  media_v1?(len: number, first: number, last: number, images: number): number
  directory_page_v1?(token: number, len: number): number
  detail_body_v1?(len: number, first: number, last: number, seq: number, at: number): number
  audit_v1?: PageWriter
  exec_v1?: PageWriter
  record_v1?(len: number, first: number, last: number, mode: number, seq: number, size: number): number
  timeline_v1?: PageWriter
  timeline_v2?: PageWriter
  conversation_v1?(len: number, last: number): number
  begin_trace?(len: number, max: number): number
  fingerprint_v1?(len: number): bigint
  begin_headers_v3?(compaction: number): number
  history_page_v1?(): number
  begin_detail?(samples: number, diagnostics: number): number
  literal_calls_v1?(len: number): number
  configure_activity_v2?(literals: number): void
  begin_activity_v1?(samples: number, diagnostics: number, detail: number): number
  begin_events?(samples: number, diagnostics: number): number
  begin_combined?(samples: number, diagnostics: number): number
  begin_inspect?(diagnostics: number): number
  begin_v2?(index: number, samples: number, diagnostics: number): number
  next_steps?(): number
  next_activity_steps_v1?(previous: number): number
  snapshot?(): number
  database_v1?(len: number): number
  feed(len: number, last: number): number
  output(): number
}

// Paired with encode_index in session-wasm. The view is borrowed only until
// the next feed. All returned fields are detached JS values.
const recordKinds = [
  'session_meta',
  'turn_context',
  'event_msg',
  'response_item',
  'token_usage_record',
  'compacted',
  'world_state',
  'rollback'
]
const diagnostics = ['JSONL_LINE_INVALID', 'JSON_DEPTH_LIMIT', 'JSON_FIELD_LIMIT'] as const

function decodeIndex(data: DataView, decoder: TextDecoder, sequence: number, headers: boolean) {
  const rows: IndexRecord[] = []
  let pos = 0
  function string() {
    const size = data.getUint16(pos, true)
    pos += 2
    if (size === 0xffff) return null
    if (pos + size > data.byteLength) throw new SessionError('WASM_RUNTIME')
    const start = pos
    pos += size
    return decoder.decode(new Uint8Array(data.buffer, data.byteOffset + start, size))
  }
  while (pos < data.byteLength) {
    if (pos + 28 > data.byteLength) throw new SessionError('WASM_RUNTIME')
    const line = data.getFloat64(pos, true)
    const byteStart = data.getFloat64(pos + 8, true)
    const byteEnd = data.getFloat64(pos + 16, true)
    const lineEnd = byteEnd + data.getUint16(pos + 24, true)
    const tag = data.getUint16(pos + 26, true)
    pos += 28
    // One entry per nonempty line, including every damaged line.
    sequence++
    if (tag >= 0xff00) {
      if (tag - 0xff00 >= diagnostics.length) throw new SessionError('WASM_RUNTIME')
      rows.push({
        line,
        sequence,
        byteStart,
        byteEnd,
        lineEnd,
        type: null,
        diagnostic: diagnostics[tag - 0xff00]
      })
    } else {
      let type = recordKinds[tag - 0x8000]
      if (tag < 0x8000) {
        if (pos + tag > data.byteLength) throw new SessionError('WASM_RUNTIME')
        type = decoder.decode(new Uint8Array(data.buffer, data.byteOffset + pos, tag))
        pos += tag
      } else if (type === undefined) throw new SessionError('WASM_RUNTIME')
      rows.push({ line, sequence, byteStart, byteEnd, lineEnd, type })
    }
    if (headers) {
      const row = rows[rows.length - 1] as IndexRecord & {
        timestamp: string | null
        payloadType: string | null
        role: string | null
        history?: [number, number]
        mediaRanges?: number[]
      }
      row.timestamp = string()
      row.payloadType = string()
      row.role = string()
      const flags = data.getUint8(pos++)
      if (flags & 1) {
        row.history = [data.getFloat64(pos, true), data.getFloat64(pos + 8, true)]
        pos += 16
      }
      if (flags & 2) {
        const n = data.getUint32(pos, true)
        pos += 4
        if (n > 131072 || pos + n * 16 > data.byteLength) throw new SessionError('WASM_RUNTIME')
        const ranges: number[] = []
        for (let i = 0; i < n * 2; i++, pos += 8) ranges.push(data.getFloat64(pos, true) - byteStart)
        row.mediaRanges = ranges
      }
    }
  }
  return rows
}

export async function assetBytes(source: URL): Promise<Uint8Array<ArrayBuffer>> {
  if (source.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node) {
    const nodeFS = 'node:fs/promises'
    const fs: typeof import('node:fs/promises') = await import(nodeFS)
    return fs.readFile(source)
  }
  const response = await fetch(source)
  if (!response.ok) throw new SessionError('WASM_INIT')
  return new Uint8Array(await response.arrayBuffer())
}

async function compile(source: WasmSource): Promise<WebAssembly.Module> {
  if (source instanceof WebAssembly.Module) return source
  return WebAssembly.compile(source instanceof URL ? await assetBytes(source) : source)
}

// Share compilation of each bundled binary. A custom source belongs to its
// caller, and a failed load must not poison subsequent requests.
export function moduleLoader(url: () => URL) {
  let cached: Promise<WebAssembly.Module> | undefined
  return (source?: WasmSource) => {
    if (source) return compile(source)
    return (cached ??= compile(url()).catch((error) => {
      cached = undefined
      throw error
    }))
  }
}

const sessionModule = moduleLoader(() => new URL('./session.wasm', import.meta.url))

export async function loadModule(options: { wasm?: WasmSource }, requireSnapshot = false) {
  try {
    const module = await sessionModule(options.wasm)
    const kinds = new Map(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))
    const required = ['begin', 'capacity', 'feed', 'output']
    if (requireSnapshot) required.push('snapshot')
    if (kinds.has('begin_v2')) required.push('begin_v2', 'next_steps')
    if (
      WebAssembly.Module.imports(module).length ||
      kinds.get('memory') !== 'memory' ||
      required.some((name) => kinds.get(name) !== 'function')
    )
      throw new SessionError('WASM_INIT')
    return module
  } catch {
    throw new SessionError('WASM_INIT')
  }
}

export function limit(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new SessionError('RESOURCE_LIMIT')
  return value
}

export function limits({ maxSamples, maxDiagnostics }: Pick<Options, 'maxSamples' | 'maxDiagnostics'>) {
  return {
    maxSamples: limit(maxSamples ?? 100_000, 100_000),
    maxDiagnostics: limit(maxDiagnostics ?? 32, 1024)
  }
}

type DetailRow = {
  source: Location
  kind: string | null
  timestamp?: string | null
  diagnostic?: IndexRecord['diagnostic']
  activity?: boolean
  body?: boolean
  payload?: { type?: string }
  sub?: string | null
}

export type DetailJob = {
  consume: DetailPage
  sessionAt(sequence: number): string | undefined
  nativeAt(sequence: number): [string, string | null][] | undefined
  execAt(sequence: number): import('./exec.js').ExecDecodeResult | undefined
  connect(engine: ReturnType<typeof bind>): void
  completed?: ReturnType<typeof bind>
}
export type DetailPage = (data: Uint8Array | undefined, rows: DetailRow[], historyPage?: boolean) => void
export function bind(
  module: WebAssembly.Module,
  options: Options,
  mode: 'index' | 'inspect' | 'summary' | 'tail' | 'database' | 'events' | 'headers' | 'compaction',
  onEvent?: (row: unknown) => void,
  detail?: DetailPage
) {
  const wasm = new WebAssembly.Instance(module).exports as unknown as Binding
  const capacity = wasm.capacity()
  if (capacity <= 0) throw new SessionError('WASM_INIT')
  const { maxSamples, maxDiagnostics } = limits(options)
  if (mode === 'database' && typeof wasm.database_v1 !== 'function') throw new SessionError('WASM_INIT')
  function begin() {
    if (mode === 'headers' || mode === 'compaction') {
      if (!wasm.begin_headers_v3) throw new SessionError('WASM_INIT')
      return wasm.begin_headers_v3(+(mode === 'compaction'))
    }
    if (mode === 'events') {
      if (wasm.begin_activity_v1) return wasm.begin_activity_v1(maxSamples, maxDiagnostics, Number(!!detail))
      if (!wasm.begin_events || !wasm.begin_v2) throw new SessionError('WASM_INIT')
      if (detail) {
        if (!wasm.begin_detail) throw new SessionError('WASM_INIT')
        return wasm.begin_detail(maxSamples, maxDiagnostics)
      }
      return wasm.begin_events(maxSamples, maxDiagnostics)
    }
    if (mode === 'inspect') {
      if (typeof wasm.begin_inspect !== 'function') throw new SessionError('WASM_INIT')
      return wasm.begin_inspect(maxDiagnostics)
    }
    if (options.includeInspection && mode !== 'index') {
      if (typeof wasm.begin_combined !== 'function' || !wasm.begin_v2) throw new SessionError('WASM_INIT')
      return wasm.begin_combined(maxSamples, maxDiagnostics)
    }
    return (wasm.begin_v2 ?? wasm.begin)(Number(mode === 'index'), maxSamples, maxDiagnostics)
  }
  let ptr = begin()
  function startFile() {
    ptr = begin()
  }
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  let sequence = 0

  function readResult<T>(length: number, raw = false): T | undefined {
    if (!length) return
    // Allocations may have grown memory and detached the previous view.
    const bytes = new Uint8Array(wasm.memory.buffer, wasm.output(), Math.abs(length))
    const text = decoder.decode(bytes)
    if (length < 0) throw new SessionError(text as ErrorCode)
    return (raw ? text : JSON.parse(text)) as T
  }
  function literalCalls(source: string) {
    if (
      !wasm.literal_calls_v1 ||
      source.length > capacity ||
      !/^\s*(?:text\s*\(|await\s|tools\.|Promise\.all|const\s|let\s)/.test(source) ||
      /[\uD800-\uDFFF]/u.test(source)
    )
      return
    const { read, written } = encoder.encodeInto(source, new Uint8Array(wasm.memory.buffer, ptr, capacity))
    if (read === source.length)
      return readResult<import('./exec.js').LiteralCall[]>(wasm.literal_calls_v1(written))
  }
  function fingerprint(data?: Uint8Array) {
    if (!wasm.fingerprint_v1) throw new SessionError('WASM_INIT')
    if (!data) return 'xxh64:' + BigInt.asUintN(64, wasm.fingerprint_v1(0)).toString(16).padStart(16, '0')
    if (data.length) {
      new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
      wasm.fingerprint_v1(data.length)
    }
  }
  function feed(data?: Uint8Array, snapshot = false) {
    if (mode === 'compaction' && data) fingerprint(data)
    else if (data) new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
    const length =
      !data && (mode === 'tail' || snapshot) ? wasm.snapshot!() : wasm.feed(data?.length ?? 0, Number(!data))
    const headers = mode === 'headers' || mode === 'compaction'
    if (length > 0 && (headers || (mode === 'index' && wasm.begin_v2))) {
      const rows = decodeIndex(
        new DataView(wasm.memory.buffer, wasm.output(), length),
        decoder,
        sequence,
        headers
      )
      sequence += rows.length
      return rows
    }
    if (mode === 'events' && length >= 0) {
      function emit(rows: DetailRow[]) {
        // Register physical rows before the event adapter attaches timing by sequence.
        detail?.(data, rows, !!data && !length && !!wasm.history_page_v1?.())
        for (const row of rows) if (row.activity || !detail || Object.hasOwn(row, 'payload')) onEvent!(row)
      }
      if (data) {
        if (length || detail) emit(readResult<DetailRow[]>(length) ?? [])
        return
      }
      const summary = readResult<Summary & { events?: DetailRow[] }>(length)
      if (!summary) return
      emit(summary.events ?? [])
      delete summary.events
      return summary
    }
    return readResult<Summary | Inspection | IndexRecord[]>(length)
  }

  function conversation(data?: Uint8Array) {
    const entry = wasm.conversation_v1
    if (!entry) throw new SessionError('WASM_INIT')
    if (data) new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
    return readResult<[number, import('./audit/conversation.js').ConversationPage]>(
      entry(data?.length ?? 0, +!data)
    )
  }
  function finishTrace() {
    return readResult<TraceReport>(wasm.feed(0, 1))
  }
  function startTrace(query: string, max: number) {
    if (!wasm.begin_trace) throw new SessionError('WASM_INIT')
    if (typeof query !== 'string' || query.length > 4096 || /[\uD800-\uDFFF]/u.test(query))
      throw new SessionError('RESOURCE_LIMIT')
    const bytes = new TextEncoder().encode(query)
    if (bytes.length > capacity) throw new SessionError('RESOURCE_LIMIT')
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes)
    readResult(wasm.begin_trace(bytes.length, limit(max, 100000)))
  }
  function stepPage<T>(previous: T[] | undefined, stamp: (value: T) => string | null): T[] | undefined {
    if (mode === 'events' && wasm.next_activity_steps_v1) {
      if (previous) {
        if (previous.length * 8 > capacity) throw new SessionError('RESOURCE_LIMIT')
        const data = new DataView(wasm.memory.buffer, ptr, previous.length * 8)
        const sparse = !!wasm.configure_activity_v2
        const count = sparse ? data.getUint32(0, true) : previous.length
        if (count > previous.length) throw new SessionError('WASM_RUNTIME')
        for (let i = 0; i < count; i++) {
          const index = sparse ? data.getUint32(i * 8 + 4, true) : i
          if (index >= previous.length) throw new SessionError('WASM_RUNTIME')
          const t = stamp(previous[index])
          data.setFloat64(i * 8, t ? Date.parse(t) : NaN, true)
        }
      }
      return readResult<T[]>(wasm.next_activity_steps_v1(previous?.length ?? 0))
    }
    if (wasm.begin_v2) return readResult<T[]>(wasm.next_steps!())
  }
  function command<T>(value: unknown): T {
    const bytes = encoder.encode(JSON.stringify(value))
    if (bytes.length > capacity) throw new SessionError('RESOURCE_LIMIT')
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes)
    return readResult<T>(wasm.database_v1!(bytes.length)) as T
  }
  // Reacquire the view after every call because WASM may grow memory.
  // Even an empty search field needs a final page to mark its boundary.
  function writePages(text: string, entry: PageWriter, start = true, end = true) {
    let pos = 0
    for (;;) {
      const page = new Uint8Array(wasm.memory.buffer, ptr, capacity)
      const { read, written } = encoder.encodeInto(text.slice(pos), page)
      if (!read && pos < text.length) throw new SessionError('WASM_INIT')
      const first = pos === 0
      pos += read
      const length = entry(written, Number(start && first), Number(end && pos === text.length))
      if (length < 0 || pos === text.length) return length
    }
  }
  function send<T>(entry: PageWriter | undefined, json: string): T {
    if (!entry) throw new SessionError('WASM_INIT')
    // Rust checks the cumulative UTF-8 byte length before committing.
    if (json.length > 64 * 1024 ** 2) throw new SessionError('RESOURCE_LIMIT')
    return readResult<T>(writePages(json, entry)) as T
  }
  // Binary entry points consume one page at a time. Empty bodies still
  // have a final page (for example a damaged compaction row).
  function binary<T>(data: Uint8Array, entry: PageWriter, raw = false) {
    let start = 0
    for (;;) {
      const page = data.subarray(start, start + capacity)
      new Uint8Array(wasm.memory.buffer, ptr, page.length).set(page)
      const last = start + page.length === data.length
      const size = entry(page.length, +(start === 0), +last)
      if (last || size < 0) return readResult<T>(size, raw)
      start += page.length
    }
  }
  function detailBody<T>(data: Uint8Array, sequence: number, at = NaN) {
    const entry = wasm.detail_body_v1
    if (!entry) throw new SessionError('WASM_INIT')
    return binary<T>(data, (len, first, last) => entry(len, first, last, sequence, at))
  }
  function record<T>(
    op:
      | 'scan'
      | 'process'
      | 'edit'
      | 'withoutMedia'
      | 'search'
      | 'inspect'
      | 'message'
      | 'visible'
      | 'markdown',
    data: Uint8Array | string,
    sequence = 0,
    size = 0
  ) {
    const entry = wasm.record_v1
    if (!entry) throw new SessionError('WASM_INIT')
    const mode = {
      scan: 1,
      process: 2,
      edit: 3,
      withoutMedia: 4,
      search: 5,
      inspect: 6,
      message: 7,
      visible: 8,
      markdown: 9
    }[op]
    return binary<T>(
      typeof data === 'string' ? encoder.encode(data) : data,
      (len, first, last) => entry(len, first, last, mode, sequence, size),
      op === 'edit'
    ) as T
  }
  function directoryPage(token: number, bytes: Uint8Array) {
    if (!wasm.directory_page_v1) throw new SessionError('WASM_INIT')
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes)
    const size = wasm.directory_page_v1(token, bytes.length)
    if (size < 0) readResult(size)
    return size === 1
  }
  const archive = <T>(message: unknown) => send<T>(wasm.archive_v1, JSON.stringify(message))
  function mediaText(data: Uint8Array) {
    if (!wasm.media_text_v1) return false
    const page = new Uint8Array(wasm.memory.buffer, ptr, capacity)
    for (let start = 0; start < data.length; start += capacity) {
      const part = data.subarray(start, start + capacity)
      page.set(part)
      if (!wasm.media_text_v1(part.length)) return false
    }
    return true
  }
  function mediaPage(data: Uint8Array, first: boolean) {
    if (!wasm.media_page_v1) throw new SessionError('WASM_INIT')
    new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
    const length = wasm.media_page_v1(data.length, +first)
    if (length < 0) readResult(length)
    return new DataView(wasm.memory.buffer, wasm.output(), length)
  }
  function media<T>(data: Uint8Array | undefined, first: boolean, images: boolean) {
    if (!wasm.media_v1) throw new SessionError('WASM_INIT')
    if (data) new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data)
    return readResult<T>(wasm.media_v1(data?.length ?? 0, +first, +!data, +images))
  }
  const timelineEntry = wasm.timeline_v2 ?? wasm.timeline_v1
  const timeline = <T>(message: unknown) => send<T>(timelineEntry, JSON.stringify(message))
  const audit = <T>(message: unknown) => send<T>(wasm.audit_v1, JSON.stringify(message))
  // Send complete JSON tokens so mixed Unicode doesn't widen a whole session
  // into one UTF-16 string. Only the final page may commit the command.
  function analyzeEvents<T>(events: string[], samples: unknown[] | undefined, detail = false) {
    const entry = timelineEntry
    if (!entry) throw new SessionError('WASM_INIT')
    const prefix = '{"analyze":{"detail":' + detail + ',"events":['
    const batch = 1024
    if (!samples && events.length <= batch) return send<T>(entry, prefix + events.join(',') + ']}}')
    if (events.length <= batch && samples && samples.length <= batch)
      return send<T>(entry, prefix + events.join(',') + '],"samples":' + JSON.stringify(samples) + '}}')
    const fragment = (text: string, first = false) => {
      const result = writePages(text, entry, first, false)
      if (result < 0) readResult(result)
    }
    fragment(prefix, true)
    for (let i = 0; i < events.length; i += batch)
      fragment((i ? ',' : '') + events.slice(i, i + batch).join(','))
    if (samples) {
      fragment('],"samples":[')
      for (let i = 0; i < samples.length; i += batch)
        fragment((i ? ',' : '') + JSON.stringify(samples.slice(i, i + batch)).slice(1, -1))
    }
    return readResult<T>(writePages(']}}', entry, false, true)) as T
  }
  return {
    capacity,
    literalCalls,
    configureActivity: wasm.configure_activity_v2,
    exec<T>(bytes: Uint8Array) {
      if (!wasm.exec_v1) throw new SessionError('WASM_INIT')
      return binary<T>(bytes, wasm.exec_v1) as T
    },
    record,
    fingerprint,
    feed,
    nextSteps: (previous?: Step[]) => stepPage(previous, (s) => s.timestamp),
    detailTimes: (previous?: (string | null)[]) => stepPage(previous, (s) => s),
    startFile,
    startTrace,
    finishTrace,
    conversation,
    command,
    timeline,
    audit,
    detailBody,
    directoryPage,
    analyzeEvents,
    eventPage: (events: string[]) => send<void>(wasm.timeline_v2, '{"eventPage":[' + events.join(',') + ']}'),
    archive,
    media,
    mediaText,
    mediaPage: wasm.media_page_v1 ? mediaPage : undefined
  }
}
