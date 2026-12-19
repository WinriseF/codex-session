// Opt-in local check. Select the largest rollout as a browser File and
// compare only digests outside the Worker. Never serve a log over HTTP.
import { readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { serveSdk } from './serve-sdk.mjs'

const worker = `
self.onmessage = async ({data:{file,mode}}) => {
  try {
    const api = await import('/sdk/index.js')
    const audit = mode==='detail' ? await import('/sdk/audit/index.js') : undefined
    const start = performance.now()
    let value
    if(audit){
      value = await audit.analyzeDetail(file,{maxDecodedBytes:8*1024**3,maxRecordBytes:512*1024**2})
    }else{
      const db = await api.createTimeline()
      try { value=await db.analyze(file) } finally { db.dispose() }
    }
    const ms = Math.round(performance.now()-start)
    const encoder = new TextEncoder()
    const hashes=[]
    // Split long arrays after measurement. Never build a single JSON
    // string for a whole trace or post the returned data to the page.
    async function check(key,part){
      const raw=JSON.stringify([key,part instanceof Map?[...part]:part])
      const digest=await crypto.subtle.digest('SHA-256',encoder.encode(raw))
      hashes.push(...new Uint8Array(digest))
    }
    for(const [key,part] of Object.entries(value)){
      if(key==='result' || key==='summary'){
        for(const [name,field] of Object.entries(part))await fieldHash(key+'.'+name,field)
      }else await fieldHash(key,part)
    }
    async function fieldHash(key,field){
      if(!Array.isArray(field))return check(key,field)
      await check(key,field.length)
      for(let i=0;i<field.length;i+=64)await check(key,field.slice(i,i+64))
    }
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(hashes))))
    postMessage({ms,digest,steps:audit?value.result.tokenUsage.samples.length:value.requests.length})
  }catch {postMessage(null)}
}
`

async function check(build, file, mode) {
  const { server, origin } = await serveSdk(build, worker, '<!doctype html><input type="file">')
  let browser
  try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    )
    const page = await context.newPage()
    await page.goto(origin)
    await page.locator('input').setInputFiles(file)
    const result = await page.evaluate(
      (mode) =>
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
          worker.postMessage({ file: document.querySelector('input').files[0], mode })
        }),
      mode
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
  if (!builds.length) builds.push('dist')
  console.log({ bytes: file.size })
  for (const mode of ['timeline', 'detail']) {
    let expected
    for (const [i, build] of builds.entries()) {
      const { ms, digest, steps } = await check(build, file.path, mode)
      const current = statSync(file.path)
      if (current.size !== file.size || current.mtimeMs !== file.mtimeMs || current.ino !== file.ino)
        throw Error('changed')
      const value = JSON.stringify(digest)
      expected ??= value
      if (value !== expected) throw Error('mismatch')
      console.log(mode, 'build', i, { ms, steps })
    }
  }
}
try {
  await run(process.argv[2], process.argv.slice(3))
} catch (error) {
  const reason = new Map([
    ['worker', 'Worker failed or exceeded three minutes'],
    ['input', 'Supply a directory with a 1 GiB rollout'],
    ['mismatch', 'Worker results differ'],
    ['changed', 'Source changed during comparison']
  ])
  console.error(
    reason.get(error.message) ?? 'Check the local directory, build assets and Chrome installation'
  )
  process.exitCode = 1
}
