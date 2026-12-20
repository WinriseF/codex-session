// Opt-in local check. Select the largest rollout as a browser File and
// compare only digests outside the Worker. Never serve a log over HTTP.
import { readdirSync, statSync, openAsBlob } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { serveSdk } from './serve-sdk.mjs'

// The Worker and Node verifier use the same inputs and hash boundaries.
// Only the trusted SDK build is imported. The local log remains a File.
async function evaluate(api, audit, file, mode) {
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
      if (mode === 'snapshot') {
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
    if (key === 'result' || key === 'summary' || key === 'entry') {
      for (const [name, field] of Object.entries(part)) await fieldHash(key + '.' + name, field)
    } else await fieldHash(key, part)
  }
  async function fieldHash(key, field) {
    if (!Array.isArray(field)) return check(key, field)
    await check(key, field.length)
    for (let i = 0; i < field.length; i += 64) await check(key, field.slice(i, i + 64))
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(hashes))))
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

async function nodeResult(build, source, mode) {
  const api = await import(pathToFileURL(resolve(build, 'index.js')))
  const audit = mode === 'detail' ? await import(pathToFileURL(resolve(build, 'audit/index.js'))) : undefined
  const file = new File([await openAsBlob(source.path)], basename(source.path), {
    lastModified: Math.trunc(source.mtimeMs)
  })
  return evaluate(api, audit, file, mode)
}

const worker = `${evaluate.toString()}
self.onmessage = async ({data:{file,mode,measure}}) => {
  const Instance = WebAssembly.Instance
  const memories = []
  // Only the SDK reader is relevant. Exclude Zstd and language grammars.
  if (measure) WebAssembly.Instance = class extends Instance {
    constructor(...args) {
      super(...args)
      if (this.exports.begin_activity_v1) memories.push(this.exports.memory)
    }
  }
  try {
    const api = await import('/sdk/index.js')
    const audit = mode==='detail' ? await import('/sdk/audit/index.js') : undefined
    const result = await evaluate(api,audit,file,mode)
    if (measure) {
      if (!memories.length) throw Error()
      result.readerBytes = Math.max(...memories.map(memory => memory.buffer.byteLength))
    }
    postMessage(result)
  }catch {postMessage(null)}
  finally {WebAssembly.Instance = Instance}
}
`

async function check(build, file, mode, measure) {
  const { server, origin } = await serveSdk(build, worker, '<!doctype html><input type="file">')
  let browser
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
    await page.locator('input').setInputFiles(file)
    const result = await page.evaluate(
      ({ mode, measure }) =>
        new Promise((resolve) => {
          const worker = new Worker('/worker.js', { type: 'module' })
          const timer = setTimeout(() => finish(null), 180000)
          function finish(data) {
            clearTimeout(timer)
            worker.terminate()
            resolve(data)
          }
          worker.onmessage = ({ data }) => finish(data)
          worker.onerror = worker.onmessageerror = () => finish(null)
          worker.postMessage({ file: document.querySelector('input').files[0], mode, measure })
        }),
      { mode, measure }
    )
    if (!result) throw Error('worker')
    return result
  } finally {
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
  const measure = builds[0] === '--bench-detail'
  if (measure) builds.shift()
  if (!builds.length) builds.push('dist')
  console.log({ bytes: file.size })
  for (const mode of measure ? ['detail'] : ['timeline', 'snapshot', 'detail']) {
    const expected = JSON.stringify((await nodeResult(builds[0], file, mode)).digest)
    const results = builds.map(() => [])
    for (let round = 0; round < (measure ? 5 : 1); round++) {
      const order = [...builds.keys()]
      if (round % 2) order.reverse()
      for (const i of order) {
        const { digest, ...stats } = await check(builds[i], file.path, mode, measure)
        const current = statSync(file.path)
        if (current.size !== file.size || current.mtimeMs !== file.mtimeMs || current.ino !== file.ino)
          throw Error('changed')
        if (JSON.stringify(digest) !== expected) throw Error('mismatch')
        results[i].push(stats)
        console.log(mode, 'build', i, stats)
      }
    }
    if (measure)
      for (const [i, runs] of results.entries()) {
        const median = (key) => runs.map((r) => r[key]).sort((a, b) => a - b)[2]
        console.log(mode, 'median', i, { ms: median('ms'), readerBytes: median('readerBytes') })
      }
  }
}
try {
  await run(process.argv[2], process.argv.slice(3))
} catch (error) {
  const reason = new Map([
    ['worker', 'Worker failed or exceeded three minutes'],
    ['input', 'Supply a directory with a 1 GiB rollout'],
    ['mismatch', 'Node and Worker results differ'],
    ['changed', 'Source changed during comparison']
  ])
  console.error(
    reason.get(error.message) ?? 'Check the local directory, build assets and Chrome installation'
  )
  process.exitCode = 1
}
