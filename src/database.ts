import { check, combineSignals, createScheduler, pump } from './input.js'
import { bind, limit, limits, loadModule } from './wasm.js'
import {
  SessionError,
  type DatabaseFilter,
  type Options,
  type PageOptions,
  type SessionDatabase,
  type Summary,
  type Step,
  type WasmSource
} from './types.js'

const encoder = new TextEncoder()
export function key(id: string) {
  if (
    !id ||
    typeof id !== 'string' ||
    id.length > 4096 ||
    encoder.encode(id).length > 4096 ||
    /[\uD800-\uDFFF]/u.test(id)
  )
    throw new SessionError('RESOURCE_LIMIT')
  return id
}

export function filter({ project, model, minBytes, maxBytes }: DatabaseFilter) {
  for (const value of [minBytes, maxBytes]) if (value !== undefined) limit(value, Number.MAX_SAFE_INTEGER)
  for (const value of [project, model])
    if (value !== undefined && (typeof value !== 'string' || value.length > 16384))
      throw new SessionError('RESOURCE_LIMIT')
  return { project, model, minBytes, maxBytes }
}

export function page({ offset = 0, limit: count }: PageOptions, fallback: number) {
  return { offset: limit(offset, 0xffff_ffff), limit: limit(count ?? fallback, 1000) }
}

/** One instance owns the summaries. No JS cache of source files or step arrays. */
export async function createSessionDatabase(
  options: Pick<Options, 'maxSamples' | 'maxDiagnostics' | 'includeInspection'> & { wasm?: WasmSource } = {}
): Promise<SessionDatabase> {
  const module = await loadModule(options)
  const config = { ...limits(options), includeInspection: options.includeInspection }
  const connect = () => bind(module, config, 'database')
  let binding: ReturnType<typeof connect> | undefined = connect()
  let active = false
  const lifetime = new AbortController()

  function ready() {
    if (lifetime.signal.aborted) throw new SessionError('DISPOSED')
    if (active) throw new SessionError('ENGINE_BUSY')
    return (binding ??= connect())
  }

  function dispose() {
    lifetime.abort()
    binding = undefined
  }

  return {
    async import(sources, { signal: external, onProgress } = {}) {
      const task = ready()
      const signal = combineSignals(lifetime.signal, external)
      check(signal)
      active = true
      try {
        const scheduler = createScheduler()
        for (let i = 0; i < sources.length; i++) {
          check(signal)
          const { sourceId, sizeBytes, input } = sources[i]
          key(sourceId)
          if (sizeBytes !== undefined) limit(sizeBytes, Number.MAX_SAFE_INTEGER)
          task.startFile()
          scheduler.bytesRead = 0
          const data = typeof input === 'function' ? input(signal) : input
          const progress = (n: number) => onProgress?.(i, n)
          // A summary import produces no index batches. Commit only after the
          // last callback so an abort cannot replace a valid prior version.
          for await (const _ of pump(data, signal, task, scheduler, progress)) {
            throw new SessionError('WASM_RUNTIME')
          }
          progress(scheduler.bytesRead)
          check(signal)
          task.command({ commit: { sourceId, sizeBytes: sizeBytes ?? scheduler.sourceBytes } })
          if (i + 1 < sources.length && scheduler.due()) await scheduler.pause()
        }
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
          dispose()
          throw new SessionError('WASM_RUNTIME')
        }
        task.command('discard')
        throw error instanceof SessionError ? error : new SessionError('INPUT_READ')
      } finally {
        active = false
      }
    },
    query(options = {}) {
      return ready().command({ query: filter(options) })
    },
    storageRanking(options = {}) {
      return ready().command({
        ranking: { filter: filter(options), ...page(options, 10) }
      })
    },
    sessionDetail(sourceId, options = {}) {
      const task = ready()
      const { offset, limit } = page(options, 100)
      const result = task.command<null | {
        sizeBytes: number
        stepCount: number
        header: Summary
        steps: Step[]
      }>({ detail: { sourceId: key(sourceId), offset, limit } })
      if (!result) return null
      const { header: summary, steps, stepCount, sizeBytes } = result
      const { steps: _, ...tokenUsage } = summary.tokenUsage
      return { sourceId, offset, stepCount, sizeBytes, summary: { ...summary, sourceId, tokenUsage }, steps }
    },
    remove(sourceId) {
      return ready().command({ remove: key(sourceId) })
    },
    clear() {
      ready()
      binding = undefined
    },
    dispose
  }
}
