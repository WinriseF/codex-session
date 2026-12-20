// Compare full results from the native Rust SDK and packaged WASM using
// immutable byte prefixes. Only aggregate counters and timings are printed.
import { readdirSync, statSync, readFileSync, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// The low-level detail pages are the shared format before the JS layer
// links object references, loads optional Shell grammars and sorts paths.
async function packagedDetail(files, start, shell) {
  const { detailCollector } = await import('../dist/audit/projection.js')
  // Explicitly exercise the browser transport even though this verifier runs in Node.
  const { readTextPage } = await import('../dist/audit/parser.js')
  const { openTimeline } = await import('../dist/timeline.js')
  const grammar = shell ? await import('../dist/audit/shell-analysis.js') : undefined
  const stats = { digests: [], steps: 0, decoded: 0, records: 0, ms: performance.now() - start }
  for (const [path, size, compression] of files) {
    const t = performance.now()
    const { refs, restored, job } = detailCollector(512 * 1024 ** 2)
    const db = await openTimeline({}, job)
    const input = createReadStream(path, { end: size - 1, highWaterMark: 1024 ** 2 })
    const { summary, sizeBytes, ...metrics } = await db
      .analyze({ input, compression }, { maxDiagnostics: 1024 })
      .finally(() => db.dispose())
    const run = job.completed.audit
    const overview = run({ detail: { finish: shell } })
    const pages = []
    for (let page = readTextPage(job.completed); page; page = readTextPage(job.completed)) pages.push(page)
    const processes = []
    if (grammar) {
      for (const page of pages) {
        for (const p of page.processes ?? []) processes.push({ command: p.command })
      }
      await grammar.driveShell(processes, run)
    }
    const [audit, diagnostics, commandStats] = run({ detail: 'files' })
    stats.ms += performance.now() - t
    stats.records += summary.recordCount
    stats.decoded += summary.bytesRead
    for (const page of pages) stats.steps += page.requests?.length ?? 0
    const hashes = [
      hash([sizeBytes, summary.bytesRead, summary.lineCount]),
      hash(refs.map((r) => [r.line, r.byteStart, r.byteEnd])),
      hash(metrics),
      hash(overview),
      hash(audit),
      hash(commandStats),
      hashHelpers(restored)
    ]
    if (shell) {
      hashes.push(hash(diagnostics))
      for (const p of processes) {
        hashes.push(
          createHash('sha256')
            .update(JSON.stringify(p.analysis, (_k, v) => (v === undefined ? null : v)))
            .digest('hex')
        )
      }
    }
    for (const page of pages) hashes.push(hash(page))
    stats.digests.push(hash(hashes))
  }
  return stats
}

// serde_json::Value and the native helper map use UTF-8 key order. Keep
// special numeric leaves distinct from ordinary JSON nulls.
function hashHelpers(restored) {
  const ordered = (v) => {
    if (Array.isArray(v)) return '[' + v.map(ordered).join(',') + ']'
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    const keys = Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + ordered(v[k])).join(',') + '}'
  }
  const helpers = Object.create(null)
  for (const [id, input] of restored) {
    const special = []
    function visit(v, path) {
      if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) {
        special.push([path, v === undefined ? 0 : Number.isNaN(v) ? 2 : Math.sign(v)])
        return null
      }
      if (Array.isArray(v)) return v.map((x, i) => visit(x, [...path, i]))
      if (v && typeof v === 'object')
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, [...path, k])]))
      return v
    }
    helpers[id] = { input: visit(input, []), special }
  }
  return createHash('sha256').update(ordered(helpers)).digest('hex')
}

async function packaged(mode) {
  const files = JSON.parse(readFileSync(0, 'utf8'))
  const start = performance.now()
  if (mode === 'detail' || mode === 'shell') {
    console.log(JSON.stringify(await packagedDetail(files, start, mode === 'shell')))
    return
  }
  const { createEngine, createTimeline } = await import('../dist/index.js')
  const compact = mode === 'snapshot' && (await (await import('../dist/timeline.js')).timelineReader({}))
  const reader = compact
    ? compact.api
    : mode === 'summary'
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
      if (compact) {
        const { entry, report } = await compact.readFile(input, { sourceId: 'projected' })
        stats.ms += performance.now() - t
        const { samples, turns, ...header } = entry
        stats.records += report.recordCount
        stats.steps += samples.length
        stats.decoded += report.bytesRead
        const raw = JSON.stringify([header, report, samples, turns], (_key, v) =>
          v === undefined ? null : v
        )
        stats.digests.push(createHash('sha256').update(raw).digest('hex'))
        continue
      }
      const result = mode === 'summary' ? await reader.summarize(input) : await reader.analyze(input)
      stats.ms += performance.now() - t
      const summary = result.summary ?? result
      stats.records += summary.recordCount
      stats.steps += summary.tokenUsage.steps.length
      stats.decoded += summary.bytesRead
      stats.digests.push(hash(result))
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
      'shell',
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
  for (const mode of ['summary', 'opaque', 'timeline', 'snapshot', 'detail', 'shell']) {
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
