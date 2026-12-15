// Test an installed tarball outside the workspace. Serve only the fixture app
// and the exact files that were shipped in the package.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { serveSdk } from './serve-sdk.mjs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const fixture = readFileSync('tests/fixtures/usage.jsonl')
const expected = JSON.parse(
  execFileSync('cargo', ['run', '--locked', '--quiet', '--example', 'summary'], { input: fixture })
)
const cwd = mkdtempSync(join(tmpdir(), 'codex-session-'))
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' })
let browser, server
try {
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cwd])
  )
  for (const { path } of pack.files) {
    assert.match(
      path,
      /^(dist\/(index|types|input|wasm)\.(js|d\.ts)|dist\/session\.wasm|README(\.zh-CN)?\.md|(GOALS|ROADMAP|CONTRIBUTING)\.md|docs\/(api|architecture|validation|migration)\.md|package\.json|LICENSE.*)$/
    )
  }
  writeFileSync(join(cwd, 'package.json'), '{"type":"module","private":true}')
  run('npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + pack.filename)
  writeFileSync(
    join(cwd, 'app.ts'),
    `
    import { createEngine, type Summary } from '@winrisef/codex-session'
    const {createReadStream} = await import('node:fs')
    const engine = await createEngine()
    const s: Summary = await engine.summarize(createReadStream('sample.jsonl'))
    console.log(JSON.stringify(s))
    engine.dispose()
  `
  )
  writeFileSync(join(cwd, 'sample.jsonl'), fixture)
  const tsc = (...args) =>
    run(
      process.execPath,
      resolve('node_modules/typescript/bin/tsc'),
      '--strict',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      ...args
    )
  tsc('--lib', 'ES2022', '--typeRoots', resolve('node_modules/@types'), '--types', 'node', 'app.ts')
  writeFileSync(
    join(cwd, 'web.ts'),
    `
    import {createEngine, createSessionTail, summarizeMany, type Summary} from '@winrisef/codex-session'
    declare const wasm: WebAssembly.Module
    declare const file: File
    const engine = await createEngine({wasm})
    const s: Summary = await engine.summarize(file.stream())
    const tail = await createSessionTail({wasm})
    const prefix: Summary | null = await tail.append(tail.bytesRead, file)
    tail.dispose()
    for await (const batch of engine.scan(file)) console.log(batch.records[0].byteEnd)
    for await (const item of summarizeMany([file, () => file.stream()], {wasm})) {
      if ('error' in item) throw item.error
      const result: Summary = item.summary
      console.log(item.index, result.bytesRead)
    }
  `
  )
  for (const lib of ['DOM', 'WebWorker']) tsc('--noEmit', '--lib', 'ES2022,' + lib, 'web.ts')
  assert.deepEqual(JSON.parse(run(process.execPath, 'app.js')), expected)

  assert.equal(
    run(
      process.execPath,
      '--input-type=module',
      '-e',
      "console.log(import.meta.resolve('@winrisef/codex-session/session.wasm').endsWith('/dist/session.wasm'))"
    ).trim(),
    'true'
  )
  const root = join(cwd, 'node_modules', pack.name, 'dist')
  // The file whitelist cannot catch absolute build paths in panic strings.
  const wasm = readFileSync(join(root, 'session.wasm'))
  for (const path of [homedir(), process.cwd(), process.env.CARGO_HOME].filter(Boolean)) {
    if (path === resolve(path) && path.length > 3)
      assert.ok(!wasm.includes(path), 'local build path embedded in installed WASM')
  }
  const workerScript = `
      import {createEngine, createSessionTail, summarizeMany} from './sdk/index.js'
      self.onmessage = async ({data}) => {
        try {
          const engine = await createEngine()
          const file = new File([data], 'test.jsonl')
          const summary = await engine.summarize(file)
          const rows = []
          for await (const batch of engine.scan(file.stream())) rows.push(...batch.records)
          engine.dispose()
          const offline = await createEngine({wasm: await (await fetch('/custom.wasm')).arrayBuffer()})
          const other = await offline.summarize(data)
          offline.dispose()
          const many = []
          for await (const item of summarizeMany([file, () => file.stream()])) {
            if (item.error) throw item.error
            many[item.index] = item.summary
          }
          const tail = await createSessionTail()
          await tail.append(0, file.slice(0, file.size - 5))
          const incremental = await tail.append(tail.bytesRead, file.slice(tail.bytesRead))
          tail.dispose()
          self.postMessage({summary,rows,other,many,incremental})
        } catch(e) { self.postMessage({error:String(e)}) }
      }`
  const local = await serveSdk(root, workerScript)
  server = local.server
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  const page = await browser.newPage()
  await page.goto(local.origin)
  const main = await page.evaluate(
    async (data) => {
      const { createEngine } = await import('/sdk/index.js')
      const errorCode = (promise) =>
        promise.then(
          () => 'unexpected success',
          (e) => e.code
        )
      const missing = await errorCode(createEngine({ wasm: new URL('/missing.wasm', location.href) }))
      const engine = await createEngine()
      const controller = new AbortController()
      const source = new ReadableStream()
      const pending = engine.summarize(source, { signal: controller.signal })
      controller.abort()
      const aborted = await errorCode(pending)
      const summary = await engine.summarize(new Uint8Array(data))
      engine.dispose()
      const disposed = await errorCode(engine.summarize(new Uint8Array(data)))
      return { missing, aborted, summary, disposed, locked: source.locked }
    },
    [...fixture]
  )
  assert.deepEqual(main, {
    missing: 'WASM_INIT',
    aborted: 'ABORTED',
    summary: expected,
    disposed: 'DISPOSED',
    locked: false
  })
  const result = await page.evaluate(
    (data) =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.js', { type: 'module' })
        const timer = setTimeout(() => reject(new Error('Worker timeout')), 10000)
        worker.onerror = (e) => reject(new Error(e.message))
        worker.onmessage = (event) => {
          clearTimeout(timer)
          worker.terminate()
          resolve(event.data)
        }
        worker.postMessage(new Uint8Array(data))
      }),
    [...fixture]
  )
  assert.equal(result.error, undefined)
  assert.deepEqual(result.summary, expected)
  assert.deepEqual(result.incremental, expected)
  assert.deepEqual(result.other, expected)
  assert.deepEqual(result.many, [expected, expected])
  assert.equal(result.rows.length, 4)
  assert.equal(result.rows.at(-1).lineEnd, fixture.length)
  console.log(
    pack.filename,
    pack.size,
    'bytes. Native, TypeScript, Node',
    process.version,
    'and Chrome page + Worker',
    browser.version(),
    'agree.'
  )
} finally {
  await browser?.close()
  server?.close()
  rmSync(cwd, { recursive: true, force: true })
}
