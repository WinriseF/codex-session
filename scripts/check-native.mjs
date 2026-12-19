// Compare full results from the native Rust SDK and packaged WASM using
// immutable byte prefixes. Only aggregate counters and timings are printed.
import { readdirSync, statSync, readFileSync, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

async function packaged(mode) {
  const files = JSON.parse(readFileSync(0, 'utf8'))
  const start = performance.now()
  const { createEngine, createTimeline } = await import('../dist/index.js')
  const reader =
    mode === 'summary'
      ? await createEngine()
      : await createTimeline(mode === 'opaque' ? { decodeExec: false } : {})
  const stats = { digests: [], steps: 0, decoded: 0, records: 0, ms: performance.now() - start }
  try {
    for (const [path, size, compression] of files) {
      const t = performance.now()
      const input = {
        input: createReadStream(path, { end: size - 1, highWaterMark: 1024 ** 2 }),
        compression
      }
      const result = mode === 'summary' ? await reader.summarize(input) : await reader.analyze(input)
      stats.ms += performance.now() - t
      const summary = result.summary ?? result
      stats.records += summary.recordCount
      stats.steps += summary.tokenUsage.steps.length
      stats.decoded += summary.bytesRead
      stats.digests.push(createHash('sha256').update(JSON.stringify(result)).digest('hex'))
    }
  } finally {
    reader.dispose()
  }
  console.log(JSON.stringify(stats))
}

function run(root, rounds) {
  if (!root || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 31) throw Error()
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.jsonl(\.(gz|zst))?$/i.test(e.name))
    .map((e) => resolve(e.parentPath, e.name))
    .sort()
    .map((p) => [p, statSync(p).size, /\.zst$/i.test(p) ? 'zstd' : /\.gz$/i.test(p) ? 'gzip' : 'none'])
    .filter(([, n]) => n > 0)
  if (!files.some(([, n]) => n >= 1024 ** 3)) throw Error()
  const input = JSON.stringify(files)
  console.log({ files: files.length, bytes: files.reduce((n, [, size]) => n + size, 0) })
  const build = execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--message-format=json',
      '-p',
      'codex-session-native',
      '--features',
      'scripts',
      '--example',
      'compare'
    ],
    { encoding: 'utf8' }
  )
  const binary = build
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((c) => c.target?.name === 'compare' && c.executable)?.executable
  if (!binary) throw Error()
  const measure = (args) => {
    const cmd =
      process.platform === 'darwin'
        ? ['/usr/bin/time', '-l', ...args]
        : process.platform === 'linux'
          ? ['/usr/bin/time', '-v', ...args]
          : args
    const p = spawnSync(cmd[0], cmd.slice(1), {
      input,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 ** 2,
      env: { ...process.env, LC_ALL: 'C' }
    })
    if (p.status !== 0)
      throw Error(/RESOURCE_LIMIT|DECOMPRESSION_FAILED|INPUT_READ/.exec(p.stderr ?? '')?.[0])
    const bytes =
      Number(/(\d+)\s+maximum resident set size/.exec(p.stderr)?.[1]) ||
      Number(/Maximum resident set size \(kbytes\):\s+(\d+)/.exec(p.stderr)?.[1]) * 1024
    return { ...JSON.parse(p.stdout), rss: Math.round(bytes / 1024 ** 2) }
  }
  for (const mode of ['summary', 'opaque', 'timeline']) {
    let reference
    const runs = { native: [], wasm: [] }
    for (let i = 0; i < rounds; i++) {
      for (const engine of i % 2 ? ['wasm', 'native'] : ['native', 'wasm']) {
        const value = measure(
          engine === 'native'
            ? [binary, mode]
            : [process.execPath, fileURLToPath(import.meta.url), '--child', mode]
        )
        reference ??= value
        const different = value.digests.filter((h, j) => h !== reference.digests[j]).length
        if (different || value.digests.length !== files.length) {
          console.error({ mode, different })
          throw Error('Results differ')
        }
        runs[engine].push(value)
        console.log(mode, i + 1, engine, Math.round(value.ms), value.rss)
      }
    }
    const { steps, records, decoded } = reference
    console.log({ mode, steps, records, decoded })
    for (const [engine, rows] of Object.entries(runs)) {
      const median = (k) => rows.map((row) => row[k]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
      console.log(engine, { ms: Math.round(median('ms')), peakMiB: median('rss') })
    }
  }
}
try {
  if (process.argv[2] === '--child') await packaged(process.argv[3])
  else run(process.argv[2], Number(process.argv[3] ?? 3))
} catch (error) {
  console.error(
    ['Results differ', 'RESOURCE_LIMIT', 'DECOMPRESSION_FAILED', 'INPUT_READ'].includes(error.message)
      ? error.message
      : 'Pass an explicit stable directory with a 1 GiB rollout, build the SDK and check the native toolchain.'
  )
  process.exitCode = 1
}
