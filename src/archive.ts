// CSAR1 stores immutable byte ranges. No entry name is used as a path.
// Hashes detect corruption. They do not authenticate an untrusted producer.
import { bind, loadModule, limit } from './wasm.js'
import { check, createScheduler, pump } from './input.js'
import { SessionError, type WasmSource } from './types.js'

interface Options {
  wasm?: WasmSource
  /** Force portable SHA-256 even on Node. */
  hash?: 'auto' | 'wasm'
  signal?: AbortSignal
}
export interface ImageOccurrence {
  byteStart: number
  byteEnd: number
  line: number
  snapshot: boolean
  rawSha256: string
  binarySha256: string
  binaryBytes: number
}
export interface ImageReport {
  sha256: string
  bytes: number
  images: ImageOccurrence[]
}
type Images = Omit<ImageReport, 'images'> & {
  images: (ImageOccurrence & { distanceBytes: number | null })[]
  uniqueStrings: number
  uniqueImages: number
  duplicateBytes: number
  snapshotBytes: number
}
const MAGIC = 'CSAR1\n'
const MAX_MANIFEST = 16 * 1024 ** 2
function invalid(): never {
  throw new SessionError('INVALID_ARCHIVE')
}

async function nativeHash(options: Options) {
  if (options.hash === 'wasm' || typeof process === 'undefined' || !process.versions?.node) return
  const name = 'node:crypto'
  const crypto: typeof import('node:crypto') = await import(name)
  return () => crypto.createHash('sha256')
}

// Consume Rust-validated ranges synchronously, before the next page may
// invalidate either view. An abandoned partial URI never contributes a digest.
function pageHashes(hash: () => import('node:crypto').Hash, binary: boolean) {
  const file = hash()
  const pairs: [string, string][] = []
  let current: { start: number; raw: ReturnType<typeof hash>; decoded?: ReturnType<typeof hash> } | undefined
  let offset = 0
  function push(bytes: Uint8Array, page?: DataView) {
    file.update(bytes)
    if (!page) return
    for (let i = 0; i < page.byteLength;) {
      const start = page.getFloat64(i, true),
        end = page.getFloat64(i + 8, true),
        size = page.getUint32(i + 16, true)
      i += 20
      if (current?.start !== start) current = { start, raw: hash(), decoded: binary ? hash() : undefined }
      current.raw.update(bytes.subarray(Math.max(start - offset, 0), end ? end - offset : undefined))
      if (size) current.decoded?.update(new Uint8Array(page.buffer, page.byteOffset + i, size))
      if (end) {
        pairs.push([current.raw.digest('hex'), current.decoded?.digest('hex') ?? ''])
        current = undefined
      }
      i += size
    }
    offset += bytes.length
  }
  return { push, pairs, finish: () => file.digest('hex') }
}

async function scanner(options: Options) {
  const engine = bind(await loadModule(options), {}, 'database')
  const signal = options.signal ?? new AbortController().signal
  const native = engine.mediaPage && (await nativeHash(options))
  async function scan<T>(blob: Blob, mode: 'inspect' | 'archive' | 'verify'): Promise<T> {
    const images = mode !== 'verify'
    check(signal)
    const hashes = native && pageHashes(native, mode === 'inspect')
    let first = true
    const scheduler = createScheduler()
    function feed(bytes?: Uint8Array): undefined {
      if (bytes) {
        if (hashes) hashes.push(bytes, images ? engine.mediaPage!(bytes, first) : undefined)
        else engine.media(bytes, first, images)
        first = false
      }
    }
    try {
      for await (const _ of pump(
        { input: blob, compression: 'none' },
        signal,
        { capacity: !images && hashes ? 1024 ** 2 : engine.capacity, feed },
        scheduler
      ))
        throw new SessionError('WASM_RUNTIME')
      check(signal)
      if (scheduler.bytesRead !== blob.size) throw new SessionError('INPUT_READ')
      if (hashes) {
        const sha256 = hashes.finish()
        if (!images) return { sha256 } as T
        if (first) engine.mediaPage!(new Uint8Array(), true)
        return engine.archive<T>({ digests: [sha256, hashes.pairs] })
      }
      const result = engine.media<T>(undefined, first, images)
      if (!result) throw new SessionError('WASM_RUNTIME')
      return result
    } catch (e) {
      if (e instanceof SessionError) throw e
      throw new SessionError(e instanceof WebAssembly.RuntimeError ? 'WASM_RUNTIME' : 'INPUT_READ')
    }
  }
  return { scan, archive: engine.archive }
}
export async function scanImages(blob: Blob, options: Options = {}) {
  return (await scanner(options)).scan<Images>(blob, 'inspect')
}

type Entry = { id: string; size: number; sha256: string; parts: number[] }
type Manifest = { lengths: number[]; files: Entry[] }
export interface ArchiveSource {
  id: string
  blob: Blob
}

type Package = { prefix: string; sourceBytes: number; duplicateBytes: number; uniqueStrings: number }
export async function createArchive(inputs: readonly ArchiveSource[], options: Options = {}) {
  if (!inputs.length || inputs.length > 10000) throw new SessionError('RESOURCE_LIMIT')
  const { scan, archive } = await scanner(options)
  const parts: Blob[] = []
  for (const { id, blob } of inputs) {
    if (typeof id !== 'string' || !id.length || id.length > 4096 || /[\uD800-\uDFFF]/u.test(id)) invalid()
    archive({ add: id })
    const ranges = await scan<[number, number][]>(blob, 'archive')
    for (const [from, to] of ranges) parts.push(blob.slice(from, to))
  }
  const { prefix, ...stats } = archive<Package>('finish')
  const blob = new Blob([prefix, ...parts], { type: 'application/octet-stream' })
  return { ...stats, blob, archiveBytes: blob.size }
}

/** Validate structure and all file hashes before exposing any reconstructed payload. */
export async function restoreArchive(
  archive: Blob,
  options: Options & { maxRestoredBytes?: number } = {}
): Promise<ArchiveSource[]> {
  const max = limit(options.maxRestoredBytes ?? 16 * 1024 ** 3, Number.MAX_SAFE_INTEGER)
  const { scan, archive: command } = await scanner(options)
  if (options.signal) check(options.signal)
  const headerSize = MAGIC.length + 8 + 64
  const header = await archive.slice(0, headerSize).text()
  if (!header.startsWith(MAGIC) || !/^[0-9a-f]{72}$/.test(header.slice(MAGIC.length))) invalid()
  const size = Number.parseInt(header.slice(MAGIC.length, MAGIC.length + 8), 16)
  if (size > MAX_MANIFEST || size + headerSize > archive.size) invalid()
  const payloadStart = headerSize + size
  const data = await archive.slice(headerSize, payloadStart).arrayBuffer()
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    invalid()
  }
  const plan = command<Manifest>({
    restore: { raw, hash: header.slice(-64), body: archive.size - payloadStart, max }
  })
  let offset = payloadStart
  const parts = plan.lengths.map((length) => {
    const start = offset
    offset += length
    return archive.slice(start, offset)
  })
  const restored: ArchiveSource[] = []
  for (const file of plan.files) {
    const blob = new Blob(file.parts.map((index) => parts[index]))
    if ((await scan<Pick<ImageReport, 'sha256'>>(blob, 'verify')).sha256 !== file.sha256) invalid()
    restored.push({ id: file.id, blob })
  }
  return restored
}
