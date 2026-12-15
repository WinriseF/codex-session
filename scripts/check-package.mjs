// Test an installed tarball outside the workspace. Serve only the fixture app
// and the exact files that were shipped in the package.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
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
      /^(dist\/(index|types|input)\.(js|d\.ts)|dist\/session\.wasm|README(\.zh-CN)?\.md|(GOALS|ROADMAP|CONTRIBUTING)\.md|docs\/(api|architecture|validation|migration)\.md|package\.json|LICENSE.*)$/
    )
  }
  writeFileSync(join(cwd, 'package.json'), '{"type":"module","private":true}')
  run('npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + pack.filename)
  writeFileSync(
    join(cwd, 'app.ts'),
    `
    import { createEngine, type Summary } from '@winrisef/codex-session'
    const engine = await createEngine()
    const s: Summary = await engine.summarize(new Uint8Array([${fixture.join(',')}]))
    console.log(JSON.stringify(s))
    engine.dispose()
  `
  )
  run(
    process.execPath,
    resolve('node_modules/typescript/bin/tsc'),
    '--strict',
    '--target',
    'ES2022',
    '--module',
    'NodeNext',
    'app.ts'
  )
  assert.deepEqual(JSON.parse(run(process.execPath, 'app.js')), expected)

  const root = join(cwd, 'node_modules', pack.name, 'dist')
  const routes = new Map([
    ['/', ['text/html', '<!doctype html><title>Local SDK check</title>']],
    [
      '/worker.js',
      [
        'text/javascript',
        `
      import {createEngine} from './sdk/index.js'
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
          self.postMessage({summary,rows,other})
        } catch(e) { self.postMessage({error:String(e)}) }
      }`
      ]
    ]
  ])
  for (const file of ['index.js', 'input.js', 'types.js', 'session.wasm']) {
    routes.set('/sdk/' + file, [
      file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
      readFileSync(join(root, file))
    ])
  }
  routes.set('/custom.wasm', routes.get('/sdk/session.wasm'))
  server = createServer((req, res) => {
    const entry = routes.get(req.url)
    if (!entry) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': entry[0] }).end(entry[1])
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  const page = await browser.newPage()
  await page.goto(origin)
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
  assert.deepEqual(result.other, expected)
  assert.equal(result.rows.length, 4)
  assert.equal(result.rows.at(-1).lineEnd, fixture.length)
  console.log(
    pack.filename,
    pack.size,
    'bytes. Native, TypeScript, Node',
    process.version,
    'and Chrome Worker',
    browser.version(),
    'agree.'
  )
} finally {
  await browser?.close()
  server?.close()
  rmSync(cwd, { recursive: true, force: true })
}
