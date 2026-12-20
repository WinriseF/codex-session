// One resident writer and at most one helper. No raw timeline events cross threads.
import type { TimelineFileReport as NativeReport } from './contracts.js'
import { describe } from './compression.js'
import { key } from './database.js'
import { check, combineSignals, readRange } from './input.js'
import { limits, limit } from './wasm.js'
import { SessionError, type EncodedInput, type ErrorCode, type ManyOptions } from './types.js'
import { timelineFile, timelineReport, type TimelineAnalysis, type TimelineFile } from './timeline.js'

export interface TimelineFileSource {
  sourceId: string
  input: Blob
  compression?: EncodedInput['compression']
}
export interface TimelineFileReport extends NativeReport {}
export type TimelineFileResult = TimelineFileReport | { sourceId: string; error: SessionError }
export interface TimelineFileOptions extends Pick<
  ManyOptions,
  'signal' | 'onProgress' | 'maxSamples' | 'maxDiagnostics'
> {
  concurrency?: 1 | 2 | 'auto'
  maxDecodedBytes?: number
  onFile?: (index: number, entry: TimelineFile, report: TimelineFileReport) => void
}

type Page = { entry: TimelineFile; report: TimelineFileReport }
/** @internal */
export type Job = { id: string; input: EncodedInput; options: ReturnType<typeof limits>; progress: boolean }
type Progress = (bytes: number) => void
/** @internal */
export type Response = Page | { bytes: number } | { error: ErrorCode } | 'ready'

export function compact(id: string, a: TimelineAnalysis): Page {
  const { lineCount, diagnostics, tokenUsage } = a.summary
  const { reasoningShareOfOutput, toolRequestRate } = a.activity
  return {
    entry: timelineFile(id, a),
    report: {
      ...timelineReport(id, a, a.sizeBytes),
      lineCount,
      warningCount: diagnostics.warningCount ?? diagnostics.count,
      sessionId: a.summary.meta.id ?? undefined,
      parentId: a.summary.meta.forkedFromId ?? undefined,
      scope: tokenUsage.scope,
      reasoningShareOfOutput,
      toolRequestRate
    }
  }
}

const large = 256 * 1024 ** 2
function parallel(files: readonly TimelineFileSource[], width: TimelineFileOptions['concurrency']) {
  if (width === 1 || files.length < 2 || files.every((s) => s.input.size >= large)) return false
  if (width === 2) return true
  const device = globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined
  if ((device?.hardwareConcurrency ?? 4) <= 2 || (device?.deviceMemory ?? 8) <= 4) return false
  return files.reduce((sum, f) => sum + f.input.size, 0) >= 8 * 1024 ** 2
}

// Node's disk-backed Blob slices can fail in native code when read from a
// different isolate. Read them here and transfer a backpressured stream.
function fileStream(blob: Blob, signal: AbortSignal) {
  let offset = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        check(signal)
        const end = Math.min(offset + 512 * 1024, blob.size)
        if (end > offset) {
          const data = await readRange(blob, { byteStart: offset, byteEnd: end }, signal)
          check(signal)
          controller.enqueue(data)
          offset = end
        }
        if (offset === blob.size) controller.close()
      }
    },
    { highWaterMark: 0 }
  )
}

// A helper owns exactly one request. A rejected startup (CSP, missing assets,
// unsupported cloning) falls back to the resident reader. Parse errors never retry.
async function helper(wasm: WebAssembly.Module, decodeExec: boolean, signal: AbortSignal) {
  let receive: (data: Response) => void = () => {}
  let failed = false
  let rejectPending: () => void = () => {}
  function lost() {
    failed = true
    rejectPending()
  }
  const url = new URL('./timeline-worker.js', import.meta.url)
  let worker: Worker | import('node:worker_threads').Worker
  if (typeof Worker !== 'undefined') {
    worker = new Worker(url, { type: 'module' })
    worker.onmessage = ({ data }) => receive(data)
    worker.onerror = (event) => {
      event.preventDefault()
      lost()
    }
    worker.onmessageerror = lost
  } else {
    if (typeof process === 'undefined' || !process.versions?.node) return
    const name = 'node:worker_threads'
    const { Worker: Thread }: typeof import('node:worker_threads') = await import(name)
    check(signal)
    worker = new Thread(url, { execArgv: [] })
    worker
      .on('message', (data) => receive(data))
      .on('error', lost)
      .on('messageerror', lost)
      .on('exit', lost)
  }
  let closed = false
  function stop() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', stop)
    lost()
    void worker.terminate()
  }
  function request(message: Job | { wasm: WebAssembly.Module; decodeExec: boolean }, progress?: Progress) {
    return new Promise<Page | 'ready' | undefined>((resolve, reject) => {
      rejectPending = () => resolve(undefined)
      if (failed) return resolve(undefined)
      receive = (data) => {
        if (data === 'ready') resolve(data)
        else if ('error' in data) reject(new SessionError(data.error))
        else if ('bytes' in data) {
          try {
            progress?.(data.bytes)
          } catch (error) {
            reject(error)
          }
        } else resolve(data)
      }
      try {
        if ('input' in message && message.input.input instanceof Blob && 'threadId' in worker) {
          const input = fileStream(message.input.input, signal)
          worker.postMessage({ ...message, input: { ...message.input, input } }, [
            input as import('node:stream/web').ReadableStream
          ])
        } else worker.postMessage(message)
      } catch {
        lost()
      }
    }).finally(() => {
      receive = () => {}
      rejectPending = () => {}
    })
  }
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(lost, 5000)
  try {
    if ((await request({ wasm, decodeExec })) === 'ready') return { stop, request }
    stop()
  } catch {
    stop()
  } finally {
    clearTimeout(timer)
  }
}

/** @internal */
export async function importFiles(
  sources: readonly TimelineFileSource[],
  opts: TimelineFileOptions,
  signal: AbortSignal,
  wasm: WebAssembly.Module,
  decodeExec: boolean | undefined,
  local: (job: Job, progress: Progress, signal: AbortSignal) => Promise<Page>,
  put: (entry: TimelineFile) => void
): Promise<TimelineFileResult[]> {
  check(signal)
  const options = limits(opts)
  const width = opts.concurrency ?? 'auto'
  if (width !== 'auto' && width !== 1 && width !== 2) throw new SessionError('RESOURCE_LIMIT')
  if (opts.maxDecodedBytes !== undefined) limit(opts.maxDecodedBytes, Number.MAX_SAFE_INTEGER)
  const ids = new Set<string>()
  const files = sources.map(({ sourceId, input, compression }, index) => {
    if (
      !(input instanceof Blob) ||
      ids.has(key(sourceId)) ||
      (compression !== undefined && !['gzip', 'zstd', 'none'].includes(compression))
    )
      throw new SessionError('RESOURCE_LIMIT')
    ids.add(sourceId)
    return { sourceId, input, compression: compression ?? describe(input).compression, index }
  })
  const stop = new AbortController()
  const active = combineSignals(stop.signal, signal)
  const results: TimelineFileResult[] = []
  const useWorker = decodeExec !== undefined && parallel(files, width)
  if (useWorker) files.sort((a, b) => b.input.size - a.input.size)
  let next = 0
  // The resident reader takes the largest files. The helper never starts
  // another large file, even if the first one is still being decompressed.
  const largeEnd = useWorker ? files.findIndex((f) => f.input.size < large) : files.length
  let small = largeEnd
  let retry: (typeof files)[number] | undefined
  let callbackFailed = false
  let startup: AbortController | undefined
  async function assist(decodeExec: boolean) {
    startup = new AbortController()
    const signal = combineSignals(active, startup.signal)
    const remote = await helper(wasm, decodeExec, signal).catch(() => undefined)
    startup = undefined
    if (remote) await lane(remote).finally(remote.stop)
  }

  async function lane(remote?: Awaited<ReturnType<typeof helper>>) {
    while (true) {
      check(active)
      const source = !remote && next < largeEnd ? files[next++] : files[small++]
      if (!source) {
        // A fast resident can finish the batch before the helper is ready.
        // Never wait for its startup timeout or cancel a job already assigned.
        startup?.abort()
        return
      }
      const { sourceId: id, input, compression, index } = source
      const job: Job = {
        id,
        input: { input, compression, maxDecodedBytes: opts.maxDecodedBytes },
        options,
        progress: !!opts.onProgress
      }
      const progress: Progress = (bytes) => {
        check(active)
        try {
          opts.onProgress?.(index, bytes)
        } catch {
          callbackFailed = true
          stop.abort()
        }
      }
      let page: Page
      try {
        if (remote) {
          const response = await remote.request(job, progress)
          check(active)
          if (!response || response === 'ready') {
            // Requeue this unread slot for the single remaining reader.
            retry = source
            return
          }
          page = response
        } else page = await local(job, progress, active)
        check(active)
        put(page.entry)
      } catch (error) {
        check(active)
        if (!(error instanceof SessionError)) throw error
        results[index] = { sourceId: id, error }
        continue
      }
      results[index] = page.report
      opts.onFile?.(index, page.entry, page.report)
    }
  }
  // Start the first read while the helper loads its module.
  const lanes = [useWorker && assist(decodeExec), lane()]
  try {
    await Promise.all(lanes)
    if (retry) {
      small = files.length
      files.push(retry)
      await lane()
    }
    check(active)
    return results
  } catch (error) {
    // A callback can fail while the other lane still owns an input lock.
    stop.abort()
    await Promise.allSettled(lanes)
    if (callbackFailed) throw new SessionError('INPUT_READ')
    throw error
  } finally {
    stop.abort()
  }
}
