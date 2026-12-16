// CSAR1 stores immutable byte ranges. No entry name is used as a path.
// Hashes detect corruption. They do not authenticate an untrusted producer.
import { loadModule, limit } from './wasm.js'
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
interface Api {
  memory: WebAssembly.Memory
  capacity(): number
  begin(index: number, samples: number, diagnostics: number): number
  media_v1(len: number, first: number, last: number, images: number): number
  output(): number
}
const MAGIC = 'CSAR1\n'
const MAX_MANIFEST = 16 * 1024 ** 2
const MAX_PARTS = 300000
const MAX_FILES = 10000
const encoder = new TextEncoder()
function invalid(): never {
  throw new SessionError('INVALID_ARCHIVE')
}
async function scanner(options: Options) {
  const module = await loadModule(options)
  const api = new WebAssembly.Instance(module).exports as unknown as Api
  if (!api.media_v1) throw new SessionError('WASM_INIT')
  const ptr = api.begin(1, 0, 0),
    capacity = api.capacity()
  if (capacity <= 0) throw new SessionError('WASM_INIT')
  const signal = options.signal ?? new AbortController().signal
  return async (blob: Blob, images: boolean): Promise<ImageReport> => {
    check(signal)
    let first = true
    // Share the input pump so an abort also interrupts a stalled Blob reader.
    function feed(bytes?: Uint8Array): undefined {
      if (!bytes) return
      new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
      if (api.media_v1(bytes.length, +first, 0, +images) < 0) throw new SessionError('RESOURCE_LIMIT')
      first = false
    }
    try {
      for await (const _ of pump(
        { input: blob, compression: 'none' },
        signal,
        { capacity, feed },
        createScheduler()
      )) {
        throw new SessionError('WASM_RUNTIME')
      }
    } catch (e) {
      if (e instanceof SessionError) throw e
      throw new SessionError(e instanceof WebAssembly.RuntimeError ? 'WASM_RUNTIME' : 'INPUT_READ')
    }
    check(signal)
    const n = api.media_v1(0, +first, 1, +images)
    if (n <= 0) throw new SessionError('WASM_RUNTIME')
    const report = JSON.parse(
      new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.output(), n))
    ) as ImageReport
    if (report.bytes !== blob.size) throw new SessionError('INPUT_READ')
    return report
  }
}

export async function scanImages(blob: Blob, options: Options = {}) {
  const report = await (await scanner(options))(blob, true)
  const raw = new Set<string>(),
    previous = new Map<string, number>()
  let duplicateBytes = 0,
    snapshotBytes = 0
  const images = report.images.map((i) => {
    const last = previous.get(i.binarySha256)
    previous.set(i.binarySha256, i.byteStart)
    const size = i.byteEnd - i.byteStart
    if (i.snapshot) snapshotBytes += size
    if (raw.has(i.rawSha256)) duplicateBytes += size
    raw.add(i.rawSha256)
    return { ...i, distanceBytes: last === undefined ? null : i.byteStart - last }
  })
  return {
    ...report,
    images,
    uniqueStrings: raw.size,
    uniqueImages: previous.size,
    duplicateBytes,
    snapshotBytes
  }
}
type Entry = { id: string; size: number; sha256: string; parts: number[] }
type Manifest = { lengths: number[]; files: Entry[] }
export interface ArchiveSource {
  id: string
  blob: Blob
}

function validId(id: string) {
  return typeof id === 'string' && id.length > 0 && id.length <= 4096
}
export async function createArchive(inputs: readonly ArchiveSource[], options: Options = {}) {
  const scan = await scanner(options)
  if (!inputs.length || inputs.length > MAX_FILES) throw new SessionError('RESOURCE_LIMIT')
  const resources = new Map<string, number>(),
    ids = new Set<string>()
  const parts: Blob[] = []
  const files: Entry[] = []
  let references = 0,
    sourceBytes = 0,
    duplicateBytes = 0
  for (const { id, blob } of inputs) {
    if (!validId(id) || ids.has(id)) invalid()
    ids.add(id)
    sourceBytes = limit(sourceBytes + blob.size, Number.MAX_SAFE_INTEGER)
    const { images, sha256 } = await scan(blob, true)
    const refs: number[] = []
    function append(from: number, to: number, hash?: string) {
      if (to === from) return
      if (++references > MAX_PARTS) throw new SessionError('RESOURCE_LIMIT')
      const existing = hash && resources.get(hash)
      if (typeof existing === 'number') {
        refs.push(existing)
        duplicateBytes += to - from
      } else {
        if (hash) resources.set(hash, parts.length)
        refs.push(parts.length)
        parts.push(blob.slice(from, to))
      }
    }
    let pos = 0
    for (const img of images) {
      append(pos, img.byteStart)
      append(img.byteStart, img.byteEnd, img.rawSha256)
      pos = img.byteEnd
    }
    append(pos, blob.size)
    files.push({ id, size: blob.size, sha256, parts: refs })
  }
  const manifest = encoder.encode(JSON.stringify({ files, lengths: parts.map((p) => p.size) }))
  if (manifest.length > MAX_MANIFEST) throw new SessionError('RESOURCE_LIMIT')
  const digest = await scan(new Blob([manifest]), false)
  const header = encoder.encode(MAGIC + manifest.length.toString(16).padStart(8, '0') + digest.sha256)
  const blob = new Blob([header, manifest, ...parts], { type: 'application/octet-stream' })
  return { blob, sourceBytes, duplicateBytes, uniqueStrings: resources.size, archiveBytes: blob.size }
}

/** Validate structure and all file hashes before exposing any reconstructed payload. */
export async function restoreArchive(
  archive: Blob,
  options: Options & { maxRestoredBytes?: number } = {}
): Promise<ArchiveSource[]> {
  const max = limit(options.maxRestoredBytes ?? 16 * 1024 ** 3, Number.MAX_SAFE_INTEGER)
  const scan = await scanner(options)
  const headerSize = MAGIC.length + 8 + 64
  const header = await archive.slice(0, headerSize).text()
  if (!header.startsWith(MAGIC) || !/^[0-9a-f]{72}$/.test(header.slice(MAGIC.length))) invalid()
  const size = Number.parseInt(header.slice(MAGIC.length, MAGIC.length + 8), 16)
  if (size > MAX_MANIFEST || size + headerSize > archive.size) invalid()
  const raw = archive.slice(headerSize, headerSize + size)
  if ((await scan(raw, false)).sha256 !== header.slice(-64)) invalid()
  let manifest: Manifest
  try {
    manifest = JSON.parse(await raw.text())
  } catch {
    invalid()
  }
  if (
    !Array.isArray(manifest?.lengths) ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0 ||
    manifest.files.length > MAX_FILES ||
    manifest.lengths.length > MAX_PARTS
  )
    invalid()
  const parts: Blob[] = []
  let offset = headerSize + size
  for (const length of manifest.lengths) {
    if (!Number.isSafeInteger(length) || length <= 0 || length > archive.size - offset) invalid()
    parts.push(archive.slice(offset, offset + length))
    offset += length
  }
  if (offset !== archive.size) invalid()
  const ids = new Set<string>(),
    restored: ArchiveSource[] = []
  let next = 0,
    total = 0,
    references = 0
  for (const file of manifest.files) {
    if (
      !validId(file?.id) ||
      ids.has(file.id) ||
      !Array.isArray(file.parts) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      typeof file.sha256 !== 'string'
    )
      invalid()
    ids.add(file.id)
    if (file.size > max - total) throw new SessionError('RESOURCE_LIMIT')
    total += file.size
    let bytes = 0
    const payload: Blob[] = []
    for (const index of file.parts) {
      if (
        ++references > MAX_PARTS ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index > next ||
        index >= parts.length
      )
        invalid()
      if (index === next) next++
      bytes += parts[index].size
      if (bytes > file.size) invalid()
      payload.push(parts[index])
    }
    if (bytes !== file.size) invalid()
    const blob = new Blob(payload)
    if ((await scan(blob, false)).sha256 !== file.sha256) invalid()
    restored.push({ id: file.id, blob })
  }
  if (next !== parts.length) invalid()
  return restored
}
