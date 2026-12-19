// Opt-in diagnostic. Read only a supplied directory. Print counts, never paths or records.
import { readdirSync, statSync, createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { createZstdDecompress, createGunzip } from 'node:zlib'
import { createTimeline, timelineFile } from '../dist/index.js'
import { analyzeDetail } from '../dist/audit/index.js'

const GiB = 1024 ** 3
const totals = {
  files: 0,
  bytes: 0,
  lines: 0,
  steps: 0,
  tokens: 0,
  uniqueResponses: 0,
  unpairedResponses: 0,
  unverifiedSteps: 0,
  duplicateResponses: 0,
  inferred: 0,
  inferredTokens: 0,
  invalid: 0,
  mismatches: 0
}
const names = {
  input_tokens: 'input',
  cached_input_tokens: 'cachedInput',
  cache_write_input_tokens: 'cacheWriteInput',
  output_tokens: 'output',
  reasoning_output_tokens: 'reasoningOutput',
  total_tokens: 'total'
}
const check = (condition) => {
  if (!condition) totals.mismatches++
}

// Fix the byte boundary once so an active plain JSONL may continue appending.
function source({ path, size }) {
  return {
    input: createReadStream(path, { end: size - 1, highWaterMark: 1024 ** 2 }),
    compression: /\.gz$/i.test(path) ? 'gzip' : /\.zst$/i.test(path) ? 'zstd' : 'none'
  }
}

// Independent reference path, using Node's decoders and JSON.parse rather than SDK projections.
async function verifyRows(file, steps, hints) {
  const { input, compression } = source(file)
  const stream =
    compression === 'none'
      ? input
      : input.pipe(compression === 'zstd' ? createZstdDecompress({ chunkSize: 1024 ** 2 }) : createGunzip())
  if (stream !== input) input.on('error', (e) => stream.destroy(e))
  const byLine = new Map(),
    ids = new Set(),
    contexts = new Map(),
    compactions = new Set()
  for (const s of steps) {
    if (!s.responseRef) {
      totals.unverifiedSteps++
      continue
    }
    check(!byLine.has(s.responseRef.line))
    byLine.set(s.responseRef.line, s)
  }
  let line = 0,
    parts = []
  function visit(buf) {
    line++
    let row
    try {
      const text = buf.toString('utf8').trim()
      if (!text) return
      row = JSON.parse(text)
    } catch {
      totals.invalid++
      return
    }
    const p = row?.payload
    if (row?.type === 'compacted') compactions.add(line)
    if (row?.type === 'turn_context' && p?.turn_id && p.model) {
      const prior = contexts.get(p.turn_id)
      contexts.set(p.turn_id, prior === undefined || prior === p.model ? p.model : null)
    }
    if (row?.type !== 'token_usage_record' || !p?.usage) return
    if (p.response_id && ids.has(p.response_id)) {
      totals.duplicateResponses++
      return
    }
    if (p.response_id) ids.add(p.response_id)
    totals.uniqueResponses++
    const step = byLine.get(line)
    if (!step) {
      totals.unpairedResponses++
      return
    }
    byLine.delete(line)
    if (p.turn_id) check(step.turnId === p.turn_id)
    if (p.model) check(step.model === p.model)
    for (const [raw, key] of Object.entries(names))
      if (p.usage[raw] != null) check(step.usage[key] === p.usage[raw])
  }
  for await (const chunk of stream) {
    let start = 0
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, i)
      visit(parts.length ? Buffer.concat([...parts, piece]) : piece)
      parts = []
      start = i + 1
    }
    if (start < chunk.length) parts.push(chunk.subarray(start))
  }
  if (parts.length) visit(Buffer.concat(parts))
  check(byLine.size === 0)
  for (const step of steps) {
    const hint = hints.get(step.sourceRef.sequence)
    if (!hint) continue
    check(
      !step.model &&
        step.responseRef?.line === step.sourceRef.line &&
        compactions.has(step.sourceRef.line + 1) &&
        contexts.get(step.turnId) === hint
    )
    totals.inferred++
    totals.inferredTokens += step.usage.total
  }
  totals.lines += line
  return line
}

async function run(root) {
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
  try {
    let start = performance.now()
    const summaries = []
    for (const [i, file] of files.entries()) {
      const a = await db.analyze(source(file))
      db.put(timelineFile(String(i), a))
      const { tokenUsage, lineCount, invalidRecords } = a.summary
      totals.tokens += tokenUsage.total?.total ?? 0
      totals.steps += tokenUsage.steps.length
      summaries.push({ tokenUsage, lineCount, invalidRecords })
    }
    const metrics = db.query()
    check(metrics.total.total === totals.tokens && metrics.activity.requestCount === totals.steps)
    console.log('Timeline ms', Math.round(performance.now() - start))
    let largest = 0
    for (const [i, file] of files.entries()) {
      const { tokenUsage, lineCount, invalidRecords } = summaries[i]
      const { steps } = tokenUsage
      start = performance.now()
      const { result, inferredModels } = await analyzeDetail(source(file), {
        maxDecodedBytes: 8 * GiB,
        maxRecordBytes: 512 * 1024 ** 2
      })
      if (file.size >= GiB && file.size > largest) {
        largest = file.size
        console.log('Large detail ms', Math.round(performance.now() - start))
      }
      const detail = result.tokenUsage
      check(
        !invalidRecords &&
          detail.samples.length === steps.length &&
          detail.total?.total === tokenUsage.total?.total
      )
      for (const [j, step] of steps.entries()) {
        const sample = detail.samples[j]
        check(sample?.sourceRef.line === step.sourceRef.line && (sample.model ?? null) === step.model)
        for (const key of Object.values(names)) check(sample?.[key] === step.usage[key])
      }
      check((await verifyRows(file, steps, inferredModels)) === lineCount)
      totals.files++
    }
    console.log(totals)
    if (totals.invalid || totals.mismatches || totals.unpairedResponses) process.exitCode = 1
  } finally {
    db.dispose()
  }
}
try {
  if (!process.argv[2]) throw Error()
  await run(process.argv[2])
} catch {
  console.error(
    'Local verification failed. Supply a readable rollout directory with a log of at least 1 GiB. Completed files:',
    totals.files
  )
  process.exitCode = 1
}
