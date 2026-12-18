// Keep precompressed copies in the deployment directory, outside the npm payload.
import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'

const root = resolve(import.meta.dirname, '../dist')
const output = process.argv[2]
if (!output || (resolve(output) + sep).startsWith(root + sep))
  throw Error('Pass an SDK output directory outside dist')

const files = globSync(['**/*.wasm', '**/*.js', '**/*.wasm.gz'], { cwd: root })
if (!files.includes('session.wasm') || !files.includes('index.js')) throw Error('Build the SDK first')

for (const file of files) {
  const dest = join(output, file)
  mkdirSync(dirname(dest), { recursive: true })
  const bytes = readFileSync(join(root, file))
  writeFileSync(dest, bytes)
  // Shell grammars are already compressed and loaded by their .gz names.
  if (file.endsWith('.gz')) continue
  const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })
  writeFileSync(dest + '.br', br)
  if (file.endsWith('.wasm')) console.log(file, bytes.length, 'bytes, Brotli', br.length, 'bytes')
}
