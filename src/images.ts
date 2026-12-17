// Optional pixel path. Nothing in the archive reader loads or invokes it.
import { SessionError, type WasmSource } from './types.js'
import { limit, moduleLoader } from './wasm.js'
import type { ImageOccurrence } from './archive.js'

const load = moduleLoader(() => new URL('./images.wasm', import.meta.url))
const maxInput = 32 * 1024 ** 2
const header = 20
export type PixelOptions = { wasm?: WasmSource; webp?: boolean; signal?: AbortSignal }
type Binding = {
  memory: WebAssembly.Memory
  reserve(size: number): number
  inspect(width: number, height: number, webp: number): number
  output(): number
}
export type ImageSignature = {
  width: number
  height: number
  hash: string
  mean: number[]
}
export type RgbaImage = { width: number; height: number; rgba: Uint8Array }
export type PixelReport = ImageSignature & { webp?: Uint8Array<ArrayBuffer>; savedBytes: number }

function invalid(): never {
  throw new SessionError('INVALID_IMAGE')
}
function check(signal?: AbortSignal) {
  if (signal?.aborted) throw new SessionError('ABORTED')
}

/** Static PNG, JPEG or WebP bytes or straight-alpha 8-bit RGBA. The optional copy is verified
 * by decoding it and comparing every channel. No metadata is carried over. */
export async function analyzeImage(
  source: Uint8Array | RgbaImage,
  options: PixelOptions = {}
): Promise<PixelReport> {
  check(options.signal)
  const raw = source instanceof Uint8Array
  const bytes = raw ? source : source.rgba
  if (!(bytes instanceof Uint8Array) || !bytes.length) invalid()
  limit(bytes.length, raw ? maxInput : maxInput * 2)
  const width = raw ? 0 : limit(source.width, 16383),
    height = raw ? 0 : limit(source.height, 16383)
  if (!raw && (!width || !height || width * height * 4 !== bytes.length)) invalid()
  let api: Binding
  try {
    const module = await load(options.wasm)
    api = new WebAssembly.Instance(module).exports as unknown as Binding
    if (!api.memory || !api.reserve || !api.output || !api.inspect) throw new SessionError('WASM_INIT')
  } catch {
    throw new SessionError('WASM_INIT')
  }
  check(options.signal)
  try {
    const ptr = api.reserve(bytes.length)
    if (!ptr) throw new SessionError('RESOURCE_LIMIT')
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
    const size = api.inspect(width, height, Number(!!options.webp))
    if (size === -2) throw new SessionError('RESOURCE_LIMIT')
    if (size < header) invalid()
    const start = api.output()
    const view = new DataView(api.memory.buffer, start, header)
    const webp =
      size > header ? new Uint8Array(api.memory.buffer, start + header, size - header).slice() : undefined
    return {
      width: view.getUint32(0, true),
      height: view.getUint32(4, true),
      hash: view.getBigUint64(8, true).toString(16).padStart(16, '0'),
      mean: Array.from(new Uint8Array(api.memory.buffer, start + 16, 4)),
      webp,
      savedBytes: webp ? Math.max(0, bytes.length - webp.length) : 0
    }
  } catch (error) {
    if (error instanceof SessionError) throw error
    throw new SessionError('WASM_RUNTIME')
  }
}

/** Use only a range from scanImages on the same immutable source. */
export async function analyzeInlineImage(blob: Blob, image: ImageOccurrence, options: PixelOptions = {}) {
  check(options.signal)
  const start = limit(image.byteStart, blob.size),
    end = limit(image.byteEnd, blob.size)
  if (end <= start) invalid()
  limit(end - start, 2 * Math.ceil(maxInput / 3) * 4 + 128)
  limit(image.binaryBytes, maxInput)
  const url = (await blob.slice(start, end).text()).replaceAll('\\/', '/')
  check(options.signal)
  const comma = url.indexOf(',')
  if (
    comma < 0 ||
    comma > 128 ||
    !/^data:image\/(?:png|jpe?g|webp)(?:;[\w=.-]+)*;base64$/i.test(url.slice(0, comma))
  )
    invalid()
  limit(url.length - comma - 1, Math.ceil(maxInput / 3) * 4)
  const data = url.slice(comma + 1)
  const fromBase64 = (Uint8Array as { fromBase64?: (data: string) => Uint8Array }).fromBase64
  let bytes
  try {
    if (fromBase64) bytes = fromBase64(data)
    else {
      const decoded = atob(data)
      bytes = new Uint8Array(decoded.length)
      for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i)
    }
  } catch {
    invalid()
  }
  if (bytes.length !== image.binaryBytes) invalid()
  return analyzeImage(bytes, options)
}

/** Review candidates only. A matching difference hash cannot establish identity. */
export function compareImageSignatures(a: ImageSignature, b: ImageSignature) {
  for (const item of [a, b]) {
    if (
      !/^[\da-f]{16}$/i.test(item.hash) ||
      item.mean.length !== 4 ||
      item.mean.some((x) => !Number.isInteger(x) || x < 0 || x > 255) ||
      !limit(item.width, 16383) ||
      !limit(item.height, 16383)
    )
      invalid()
  }
  let bits = BigInt('0x' + a.hash) ^ BigInt('0x' + b.hash),
    distance = 0
  while (bits) {
    distance++
    bits &= bits - 1n
  }
  const colorDelta = Math.max(...a.mean.map((v, i) => Math.abs(v - b.mean[i])))
  const x = a.width * b.height,
    y = b.width * a.height
  const aspectDelta = Math.abs(x - y) / Math.max(x, y)
  return {
    distance,
    colorDelta,
    aspectDelta,
    similar: distance <= 6 && colorDelta <= 12 && aspectDelta <= 0.02
  }
}
