// Explicit local input only. Compare two builds on identical byte prefixes, never write log copies.
import { openAsBlob, readdirSync, statSync, createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
const GiB = 1024 ** 3
const root = process.argv[2]
function files() {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.jsonl(?:\.(gz|zst))?$/i.test(e.name))
    .map((e) => resolve(e.parentPath, e.name))
    .sort()
}
function load(path, n) {
  return {
    input: createReadStream(path, { end: n - 1, highWaterMark: 1024 ** 2 }),
    compression: /\.zst$/i.test(path) ? 'zstd' : /\.gz$/i.test(path) ? 'gzip' : 'none'
  }
}
// Keep the import and first global query comparable with import mode.
// Time a fixed number of resident queries, including result decoding.
function residentQueries(db, metrics, mode) {
  const rankings = ['largest', 'smallest', 'newest', 'oldest', 'tokens', 'steps', 'duration'].flatMap(
    (order) => [0, 10].map((offset) => ({ order, offset, limit: 10 }))
  )
  const filters = [
    {},
    { minBytes: GiB },
    { project: metrics.projects[0]?.key },
    { dateFrom: metrics.daily[Math.floor(metrics.daily.length / 2)]?.key }
  ]
  const batch =
    mode === 'ranking'
      ? () => rankings.map((page) => db.storageRanking(page))
      : () => filters.map((filter) => db.query(filter))
  batch()
  const start = performance.now()
  let results
  const rounds = mode === 'ranking' ? 500 : 10
  for (let i = 0; i < rounds; i++) results = batch()
  return { queryMs: performance.now() - start, results }
}

async function child() {
  const [dir, mode] = process.argv.slice(3)
  const paths = files()
  const { sizes, key } = JSON.parse(process.env.ROLLOUT_BENCH)
  if (hash(paths) !== key || sizes.some((n, i) => statSync(paths[i]).size < n)) throw Error('changed')
  const api = await import(pathToFileURL(resolve(dir, 'index.js')))
  const resident = mode === 'query' || mode === 'ranking'
  const audit =
    !resident && !['timeline', 'import', 'blob-import'].includes(mode)
      ? await import(pathToFileURL(resolve(dir, 'audit/index.js')))
      : null
  const n = Math.max(...sizes)
  const largest = paths[sizes.indexOf(n)]
  // Exercise the disk Blob path on immutable archives. Plain JSONL may
  // still be appending, so read those files with the usual bounded stream.
  const archives = new Map()
  if (mode === 'blob-import') {
    for (const [i, path] of paths.entries()) {
      if (sizes[i] && /\.zst$/i.test(path))
        archives.set(i, { input: (await openAsBlob(path)).slice(0, sizes[i]), compression: 'zstd' })
    }
    if (!archives.size) throw Error('missing zstd archive')
  }
  const file = ['messages', 'files', 'search', 'blob-detail'].includes(mode)
    ? new File(
        [(await openAsBlob(largest)).slice(0, n)],
        'rollout.jsonl' + (/\.(gz|zst)$/i.exec(largest)?.[0] ?? ''),
        { lastModified: 0 }
      )
    : undefined
  const high = {}
  function sample() {
    const m = process.memoryUsage()
    for (const k of ['heapUsed', 'arrayBuffers', 'external']) high[k] = Math.max(high[k] || 0, m[k])
  }
  const timer = setInterval(sample, 40).unref()
  const start = performance.now()
  let value, queryMs, importMs
  if (mode === 'messages') {
    value = await audit.searchFile(
      { file, query: 'codex', mode: 'messages' },
      { cache: new audit.SearchCache(8 * 1024 ** 2) }
    )
  } else if (mode === 'files') {
    value = await audit.searchFile({ file, query: 'src/', mode })
  } else if (mode === 'search') {
    const reader = audit.createTraceReader(file)
    try {
      value = { lines: await reader.search('codex') }
    } finally {
      reader.dispose()
    }
  } else if (audit) {
    value = await audit.analyzeDetail(file ?? load(largest, n), {
      maxDecodedBytes: 8 * GiB,
      maxRecordBytes: 512 * 1024 ** 2
    })
  } else {
    const db = await api.createTimeline()
    try {
      if (mode === 'import' || resident || mode === 'blob-import') {
        const reports = await db.import(
          sizes.flatMap((size, i) =>
            size ? [{ sourceId: String(i), input: () => archives.get(i) ?? load(paths[i], size) }] : []
          )
        )
        value = { reports, metrics: db.query() }
        if (resident) {
          importMs = Math.round(performance.now() - start)
          const measured = residentQueries(db, value.metrics, mode)
          queryMs = Math.round(measured.queryMs)
          value.queries = measured.results
        }
      } else {
        for (const [i, size] of sizes.entries()) {
          if (size) db.put(api.timelineFile(String(i), await db.analyze(load(paths[i], size))))
        }
        value = db.query()
      }
    } finally {
      db.dispose()
    }
  }
  const ms = queryMs ?? Math.round(performance.now() - start)
  clearInterval(timer)
  sample()
  const rss = process.resourceUsage().maxRSS / 1024
  // Hash after sampling to keep validation out of peak RSS and latency.
  const checksum = createHash('sha256')
  for (const [k, v] of Object.entries(value)) {
    checksum.update(k)
    if (v instanceof Map) checksum.update(JSON.stringify([...v]))
    else if (k === 'result')
      for (const [name, part] of Object.entries(v)) {
        checksum.update(name)
        if (Array.isArray(part)) for (const row of part) checksum.update(JSON.stringify(row))
        else checksum.update(JSON.stringify(part))
      }
    else checksum.update(JSON.stringify(v) ?? '-')
  }
  console.log(
    JSON.stringify({
      ms,
      importMs,
      rss,
      ...Object.fromEntries(Object.entries(high).map(([k, n]) => [k, n / 1024 ** 2])),
      digest: checksum.digest('hex')
    })
  )
}
function hash(x) {
  return createHash('sha256').update(JSON.stringify(x)).digest('hex')
}
function parent() {
  const paths = files(),
    sizes = paths.map((p) => statSync(p).size)
  if (Math.max(...sizes) < GiB) throw Error()
  const builds = process.argv.slice(3)
  if (!builds.length) builds.push('dist')
  const env = { ...process.env, ROLLOUT_BENCH: JSON.stringify({ sizes, key: hash(paths) }) }
  console.log({ files: paths.length, bytes: sizes.reduce((a, b) => a + b, 0), largest: Math.max(...sizes) })
  const defaults = ['timeline', 'detail', 'messages', 'search']
  const modes = process.env.CODEX_SESSION_BENCH_MODES?.split(',') ?? defaults
  for (const mode of modes) {
    if (![...defaults, 'import', 'files', 'query', 'ranking', 'blob-import', 'blob-detail'].includes(mode))
      throw Error('mode')
    const fields = ['ms', 'rss', 'heapUsed', 'external', 'arrayBuffers']
    if (mode === 'query' || mode === 'ranking') fields.push('importMs')
    let digest
    const results = builds.map(() => [])
    for (let i = 0; i < 5; i++) {
      for (const j of i % 2 ? builds.map((_, j) => j).reverse() : builds.map((_, j) => j)) {
        const result = JSON.parse(
          execFileSync(process.execPath, [fileURLToPath(import.meta.url), root, builds[j], mode], {
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
          })
        )
        digest ??= result.digest
        if (result.digest !== digest) throw Error('mismatch')
        results[j].push(result)
        console.log(
          mode,
          i + 1,
          'build',
          j,
          result.ms,
          Math.round(result.rss),
          ...(result.importMs !== undefined ? [result.importMs] : [])
        )
      }
    }
    for (const [j, r] of results.entries())
      console.log(
        mode,
        'median',
        j,
        Object.fromEntries(fields.map((k) => [k, Math.round(r.map((x) => x[k]).sort((a, b) => a - b)[2])]))
      )
  }
}
try {
  if (!root) throw Error()
  if (process.env.ROLLOUT_BENCH) await child()
  else parent()
} catch (e) {
  console.error(
    e.message === 'mismatch'
      ? 'Output differs'
      : 'Supply a stable local directory with a 1 GiB rollout and built SDK directories'
  )
  process.exitCode = 1
}
