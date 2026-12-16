// CSAR1 stores immutable byte ranges. No entry name is used as a path.
// Hashes detect corruption. They do not authenticate an untrusted producer.
import { bind, loadModule, limit } from './wasm.js'
import { check, createScheduler, pump } from './input.js'
import { SessionError, type WasmSource } from './types.js'

interface Options {
  wasm?: WasmSource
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

async function scanner(options: Options) {
  const engine = bind(await loadModule(options), {}, 'database')
  const signal = options.signal ?? new AbortController().signal
  async function scan<T>(blob: Blob, images: boolean): Promise<T> {
    check(signal)
    let first = true
    const scheduler = createScheduler()
    function feed(bytes?: Uint8Array): undefined {
      if (bytes) {
        engine.media(bytes, first, images)
        first = false
      }
    }
    try {
      for await (const _ of pump(
        { input: blob, compression: 'none' },
        signal,
        { capacity: engine.capacity, feed },
        scheduler
      ))
        throw new SessionError('WASM_RUNTIME')
      check(signal)
      if (scheduler.bytesRead !== blob.size) throw new SessionError('INPUT_READ')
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
  return (await scanner(options)).scan<Images>(blob, true)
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
    const ranges = await scan<[number, number][]>(blob, true)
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
    if ((await scan<ImageReport>(blob, false)).sha256 !== file.sha256) invalid()
    restored.push({ id: file.id, blob })
  }
  return restored
}
