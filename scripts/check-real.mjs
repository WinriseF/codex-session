// Opt-in diagnostic. Read only a supplied directory. Print counts, never paths or records.
import { readdirSync, statSync, createReadStream, openAsBlob } from 'node:fs'
import { resolve } from 'node:path'
import { createZstdDecompress, createGunzip } from 'node:zlib'
import { verifyRows } from './verify-rows.mjs'
import { checkCommandInventory } from './rollout-shapes.mjs'
import { measurePricing } from './measure-pricing.mjs'
import { createEngine, createTimeline, inspectTrace, timelineSnapshot } from '../dist/index.js'
import { analyzeDetail } from '../dist/audit/index.js'

const GiB = 1024 ** 3
const totals = {
  files: 0,
  bytes: 0,
  steps: 0,
  tokens: 0,
  mismatches: 0
}
const issues = {}
function check(label, condition) {
  if (!condition) {
    totals.mismatches++
    issues[label] = (issues[label] ?? 0) + 1
  }
}

// Fix the byte boundary once so an active plain JSONL may continue appending.
function source({ path, size }) {
  return {
    input: createReadStream(path, { end: size - 1, highWaterMark: 1024 ** 2 }),
    compression: /\.gz$/i.test(path) ? 'gzip' : /\.zst$/i.test(path) ? 'zstd' : 'none'
  }
}

// Independent reference path, using Node's decoders and JSON.parse rather than SDK projections.
function decoded(file) {
  const { input, compression } = source(file)
  const stream =
    compression === 'none'
      ? input
      : input.pipe(compression === 'zstd' ? createZstdDecompress({ chunkSize: 1024 ** 2 }) : createGunzip())
  if (stream !== input) input.on('error', (e) => stream.destroy(e))
  return stream
}

async function run(root, zstdBlobs) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && /\.jsonl(?:\.(?:gz|zst))?$/i.test(f.name))
    .map((f) => {
      const path = resolve(f.parentPath, f.name)
      return { path, size: statSync(path).size }
    })
    .filter((f) => f.size)
  totals.bytes = files.reduce((n, f) => n + f.size, 0)
  if (totals.bytes < GiB || !files.some((f) => f.size >= GiB)) throw Error()
  const db = await createTimeline()
  const engine = await createEngine()
  try {
    for (const [i, file] of files.entries()) {
      // Reopen a stream for each pass. The reference decoder always uses
      // createReadStream, independently of the SDK's Blob input path.
      const archive =
        zstdBlobs && /\.zst$/i.test(file.path) ? (await openAsBlob(file.path)).slice(0, file.size) : undefined
      const read = () => (archive ? { input: archive, compression: 'zstd' } : source(file))
      const analysis = await db.analyze(read())
      const snapshot = timelineSnapshot(String(i), analysis)
      db.put(snapshot.entry)
      const { summary } = analysis
      check('valid summary', summary.invalidRecords === 0)
      check('input size', analysis.sizeBytes === file.size)
      const index = []
      for await (const batch of engine.scan(read())) index.push(...batch.records)
      const limits = { maxDecodedBytes: 8 * GiB, maxRecordBytes: 512 * 1024 ** 2 }
      // Shell analysis can reduce read-only processes to file occurrences.
      // Retain just the evidence needed to check their original exit codes.
      const runs = (await analyzeDetail(read(), { ...limits, shell: false })).result.processes.map(
        ({ callId, status, exitCode, continuationCallIds, sourceRefs }) => ({
          callId,
          status,
          exitCode,
          continuationCallIds,
          sourceRefs
        })
      )
      const detail = await analyzeDetail(read(), limits)
      check('detail size', detail.result.source.size === file.size)
      const { stats, errors } = await verifyRows(
        decoded(file),
        index,
        summary,
        detail,
        measurePricing(snapshot, detail),
        analysis,
        runs,
        await inspectTrace(read(), { maxMatches: 100000 })
      )
      const { inventory } = await engine.inspect(read())
      checkCommandInventory(stats, inventory, check)
      for (const [key, n] of Object.entries(stats)) totals[key] = (totals[key] ?? 0) + n
      for (const [key, n] of Object.entries(errors)) issues[key] = (issues[key] ?? 0) + n
      totals.files++
    }
    const metrics = db.query()
    check('directory total', metrics.total.total === totals.tokens)
    check('directory steps', metrics.activity.requestCount === totals.steps)
    check('directory unallocated', metrics.unallocatedTokens === totals.unallocatedTokens)
    check('directory step tokens', metrics.total.total - metrics.unallocatedTokens === totals.stepTokens)
    console.log(totals)
    if (Object.keys(issues).length) console.error(issues)
    if (totals.invalid || totals.mismatches || totals.unpairedResponses) process.exitCode = 1
  } finally {
    db.dispose()
    engine.dispose()
  }
}
try {
  if (!process.argv[2]) throw Error()
  await run(process.argv[2], process.argv[3] === '--zstd-blobs')
} catch {
  console.error(
    'Local verification failed. Supply a readable rollout directory with a log of at least 1 GiB. Completed files:',
    totals.files
  )
  process.exitCode = 1
}
