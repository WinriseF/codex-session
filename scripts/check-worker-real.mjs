// Opt-in local check. Select rollouts as browser Files and
// compare only digests outside the Worker. Never serve a log over HTTP.
import { spawnSync } from 'node:child_process'
import { createReadStream, readdirSync, statSync, openAsBlob } from 'node:fs'
import { Readable } from 'node:stream'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { serveSdk } from './serve-sdk.mjs'

// The Worker and Node verifier use the same inputs and hash boundaries.
// Only the trusted SDK build is imported. The local log remains a File.
async function evaluate(api, audit, files, mode, concurrency, cancelFirst, afterAnalysis) {
  const [file] = files
  let firstProgressMs
  const start = performance.now()
  let value
  if (audit) {
    value = await audit.analyzeDetail(file, {
      maxDecodedBytes: 8 * 1024 ** 3,
      maxRecordBytes: 512 * 1024 ** 2
    })
  } else {
    const db = await api.createTimeline()
    try {
      if (mode === 'folder') {
        const sources = files.map((input, i) => ({ sourceId: String(i), input }))
        // The smoke check cancels after one commit and retries on the same
        // instance. Timed runs always start from an empty database.
        if (cancelFirst) {
          const abort = new AbortController()
          let committed
          try {
            await db.importFiles(sources, {
              concurrency,
              signal: abort.signal,
              onFile(index) {
                committed = String(index)
                abort.abort()
              }
            })
            throw Error('cancel')
          } catch (error) {
            if (error.code !== 'ABORTED') throw error
          }
          const ids = db.query().sourceIds
          if (ids.length !== 1 || ids[0] !== committed) throw Error('cancel')
        }
        const entries = []
        const reports = await db.importFiles(sources, {
          concurrency,
          onProgress(index) {
            if (index === 0) firstProgressMs ??= Math.round(performance.now() - start)
          },
          onFile(index, entry) {
            if (entries[index] || entry.id !== String(index)) throw Error('import')
            entries[index] = entry
          }
        })
        if (
          reports.length !== files.length ||
          files.some(
            (file, i) =>
              !entries[i] || reports[i]?.sourceId !== String(i) || reports[i].sizeBytes !== file.size
          )
        )
          throw Error('import')
        value = { entries, reports, metrics: db.query() }
      } else if (mode === 'snapshot') {
        const [result] = await db.importFiles([{ sourceId: 'projected', input: file }], {
          onFile(_index, entry, report) {
            value = { entry, report }
          }
        })
        if (result.error || !value) throw Error('import')
        value.metrics = db.query()
      } else value = await db.analyze(file)
    } finally {
      db.dispose()
    }
  }
  const ms = Math.round(performance.now() - start)
  if (afterAnalysis) await afterAnalysis()
  const encoder = new TextEncoder()
  const hashes = []
  // Split long arrays after measurement. Never build a single JSON
  // string for a whole trace or post the returned data to the page.
  async function check(key, part) {
    const raw = JSON.stringify([key, part instanceof Map ? [...part] : part])
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(raw))
    hashes.push(...new Uint8Array(digest))
  }
  for (const [key, part] of Object.entries(value)) {
    if (key === 'entries') {
      for (const [index, entry] of part.entries())
        for (const [name, field] of Object.entries(entry)) await fieldHash(index + '.' + name, field)
    } else if (key === 'result' || key === 'summary' || key === 'entry') {
      for (const [name, field] of Object.entries(part)) await fieldHash(key + '.' + name, field)
    } else await fieldHash(key, part)
  }
  async function fieldHash(key, field) {
    // Some result fields contain several long arrays. Hash each list in
    // chunks too, preserving the order and names of its parent fields.
    if (['result.activity', 'result.tokenUsage', 'result.performance', 'result.fileAudit'].includes(key)) {
      await check(key, Object.keys(field))
      for (const [name, item] of Object.entries(field)) await fieldHash(key + '.' + name, item)
      return
    }
    if (!Array.isArray(field)) return check(key, field)
    await check(key, field.length)
    for (let i = 0; i < field.length; i += 64) await check(key, field.slice(i, i + 64))
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(hashes))))
  if (mode === 'folder')
    return { ms, digest, firstProgressMs, steps: value.reports.reduce((n, r) => n + r.stepCount, 0) }
  return {
    ms,
    digest,
    steps: audit
      ? value.result.tokenUsage.samples.length
      : mode === 'snapshot'
        ? value.entry.samples.length
        : value.requests.length
  }
}

async function nodeResult(build, sources, mode) {
  const api = await import(pathToFileURL(resolve(build, 'index.js')))
  const audit = mode === 'detail' ? await import(pathToFileURL(resolve(build, 'audit/index.js'))) : undefined
  const files = await Promise.all(
    sources.map(async ({ path, size, mtimeMs }) => {
      const file = new File([(await openAsBlob(path)).slice(0, size)], basename(path), {
        lastModified: Math.trunc(mtimeMs)
      })
      // Disk-backed Node Blobs reject any append after opening. Read exactly
      // the initial prefix of a live JSONL through an ordinary file stream.
      if (mode === 'folder' && size && /\.jsonl$/i.test(path))
        file.stream = () =>
          Readable.toWeb(createReadStream(path, { end: size - 1, highWaterMark: 1024 ** 2 }), {
            strategy: { highWaterMark: 1 }
          })
      return file
    })
  )
  return evaluate(api, audit, files, mode, 1)
}

const worker = `${evaluate.toString()}
self.onmessage = async ({data:{files,mode,measure,sample}}) => {
  const Instance = WebAssembly.Instance
  const memories = []
  let readerBytes = 0
  // Count actual completed jobs so a silent serial fallback cannot pass.
  let remote = 0, terminated = 0
  if (mode === 'folder') self.Worker = class extends Worker {
    constructor(...args) {
      super(...args)
      remote = 0
      this.addEventListener('message', ({data}) => { if (data?.entry) remote++ })
    }
    terminate() {
      terminated++
      super.terminate()
    }
  }
  // Only the SDK reader is relevant. Exclude Zstd and language grammars.
  if (measure) WebAssembly.Instance = class extends Instance {
    constructor(...args) {
      super(...args)
      if (this.exports.begin_activity_v1) {
        // Keep the database, but release each completed local file reader.
        if (mode === 'folder' && memories.length > 1)
          readerBytes = Math.max(readerBytes, memories.pop().buffer.byteLength)
        memories.push(this.exports.memory)
      }
    }
  }
  try {
    const api = await import('/sdk/index.js')
    const audit = mode==='detail' ? await import('/sdk/audit/index.js') : undefined
    const cancelFirst = mode === 'folder' && !measure
    // Hold the result while the harness takes an end-of-analysis sample.
    // Do not start hashing or post any log content across the boundary.
    const afterAnalysis = sample && (() => new Promise(resolve => {
      self.onmessage = resolve
      postMessage('analyzed')
    }))
    const result = await evaluate(api,audit,files,mode,2,cancelFirst,afterAnalysis)
    if (mode === 'folder') {
      if (!remote || terminated !== (cancelFirst ? 2 : 1)) throw Error()
      result.remote = remote
      if (cancelFirst) result.retried = true
    }
    if (measure) {
      if (!memories.length) throw Error()
      result.readerBytes = Math.max(readerBytes, ...memories.map(m => m.buffer.byteLength))
    }
    postMessage(result)
  }catch {postMessage(null)}
  finally {WebAssembly.Instance = Instance}
}
`

// Sample only the fresh test browser's renderers. Never sum RSS across
// processes, since that would count shared pages more than once.
async function sampleRenderers(browser) {
  const session = await browser.newBrowserCDPSession()
  const { processInfo } = await session.send('SystemInfo.getProcessInfo')
  await session.detach()
  const pids = processInfo.filter((p) => p.type === 'renderer').map((p) => p.id)
  if (!pids.length) throw Error('rss')
  let peakKiB = 0,
    analysisMiB
  function sample() {
    const { status, stdout } = spawnSync('/bin/ps', ['-p', pids.join(','), '-o', 'rss='], {
      encoding: 'utf8'
    })
    if (status !== 0) peakKiB = NaN
    else peakKiB = Math.max(peakKiB, ...stdout.trim().split(/\s+/).map(Number))
  }
  const timer = setInterval(sample, 100)
  return {
    stop: () => clearInterval(timer),
    analyzed() {
      sample()
      analysisMiB = Math.round(peakKiB / 1024)
      peakKiB = 0
    },
    peaks() {
      sample()
      if (!analysisMiB || !peakKiB) throw Error('rss')
      const verificationMiB = Math.round(peakKiB / 1024)
      return { analysisMiB, verificationMiB, rendererMiB: Math.max(analysisMiB, verificationMiB) }
    }
  }
}

async function check(build, sources, mode, measure) {
  const { server, origin } = await serveSdk(build, worker, '<!doctype html><input type="file" multiple>')
  let browser, rss
  try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
    const context = await browser.newContext({
      serviceWorkers: 'block',
      locale: Intl.Collator().resolvedOptions().locale
    })
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    )
    const page = await context.newPage()
    await page.goto(origin)
    await page.locator('input').setInputFiles(sources.map((s) => s.path))
    if (measure && process.env.CODEX_SESSION_RENDERER_RSS === '1') {
      rss = await sampleRenderers(browser)
      await page.exposeFunction('analyzed', rss.analyzed)
    }
    const result = await page.evaluate(
      ({ mode, measure, sizes, sample }) =>
        new Promise((resolve) => {
          const worker = new Worker('/worker.js', { type: 'module' })
          const timer = setTimeout(() => finish(null), 180000)
          function finish(data) {
            clearTimeout(timer)
            worker.terminate()
            resolve(data)
          }
          worker.onmessage = ({ data }) => {
            if (data !== 'analyzed') return finish(data)
            window.analyzed().then(
              () => worker.postMessage('continue'),
              () => finish(null)
            )
          }
          worker.onerror = worker.onmessageerror = () => finish(null)
          const selected = Array.from(document.querySelector('input').files)
          if (selected.length !== sizes.length || selected.some((f, i) => f.size < sizes[i]))
            return finish(null)
          const files = selected.map((file, i) =>
            file.size === sizes[i] ? file : new File([file.slice(0, sizes[i])], file.name)
          )
          worker.postMessage({ files, mode, measure, sample })
        }),
      { mode, measure, sample: !!rss, sizes: sources.map((s) => s.size) }
    )
    if (!result) throw Error('worker')
    if (rss) Object.assign(result, rss.peaks())
    return result
  } finally {
    rss?.stop()
    await browser?.close()
    server.close()
  }
}
async function run(root, builds) {
  if (!root) throw Error('input')
  const candidates = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.jsonl(?:\.(?:gz|zst))?$/i.test(e.name))
    .map((e) => resolve(e.parentPath, e.name))
    .map((path) => ({ path, ...statSync(path) }))
    .sort((a, b) => b.size - a.size)
  const file = candidates[0]
  if (!file || file.size < 1024 ** 3) throw Error('input')
  const folder = builds[0] === '--bench-folder' || builds[0] === '--folder'
  const measure = builds[0] === '--bench-detail' || builds[0] === '--bench-folder'
  if (measure || folder) builds.shift()
  if (!builds.length) builds.push('dist')
  const sources = folder ? candidates : [file]
  if (folder && !sources.some((s) => s.size < 256 * 1024 ** 2)) throw Error('small')
  console.log({ files: sources.length, bytes: sources.reduce((n, s) => n + s.size, 0), largest: file.size })
  const modes = folder ? ['folder'] : measure ? ['detail'] : ['timeline', 'snapshot', 'detail']
  for (const mode of modes) {
    const expected = JSON.stringify((await nodeResult(builds[0], sources, mode)).digest)
    const results = builds.map(() => [])
    for (let round = 0; round < (measure ? 5 : 1); round++) {
      const order = [...builds.keys()]
      if (round % 2) order.reverse()
      for (const i of order) {
        const { digest, ...stats } = await check(builds[i], sources, mode, measure)
        for (const source of sources) {
          const current = statSync(source.path)
          const appended = folder && /\.jsonl$/i.test(source.path) && current.size > source.size
          if (
            current.ino !== source.ino ||
            (!appended && (current.size !== source.size || current.mtimeMs !== source.mtimeMs))
          )
            throw Error('changed')
        }
        if (JSON.stringify(digest) !== expected) throw Error('mismatch')
        results[i].push(stats)
        console.log(mode, 'build', i, stats)
      }
    }
    if (measure)
      for (const [i, runs] of results.entries()) {
        const median = (key) => runs.map((r) => r[key]).sort((a, b) => a - b)[2]
        console.log(mode, 'median', i, {
          ms: median('ms'),
          readerBytes: median('readerBytes'),
          ...(runs[0].rendererMiB && {
            analysisMiB: median('analysisMiB'),
            verificationMiB: median('verificationMiB'),
            rendererMiB: median('rendererMiB')
          }),
          ...(folder && { firstProgressMs: median('firstProgressMs') })
        })
      }
  }
}
try {
  await run(process.argv[2], process.argv.slice(3))
} catch (error) {
  const reason = new Map([
    ['import', 'Incomplete or failed file import'],
    ['rss', 'Renderer sampling requires Chrome renderer PIDs and /bin/ps with RSS support'],
    ['worker', 'Worker failed or exceeded three minutes'],
    ['small', 'Folder check also requires a file under 256 MiB'],
    ['input', 'Supply a directory with a 1 GiB rollout'],
    ['mismatch', 'Node and Worker results differ'],
    ['changed', 'Source changed during comparison']
  ])
  console.error(
    reason.get(error.message) ?? 'Check the local directory, build assets and Chrome installation'
  )
  process.exitCode = 1
}
