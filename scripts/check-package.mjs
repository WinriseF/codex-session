// Test an installed tarball outside the workspace. Serve only the fixture app
// and the exact files that were shipped in the package.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { distFiles, runtimeFiles } from './sdk-assets.mjs'
import { checkDocs } from './check-docs.mjs'
import { serveSdk } from './serve-sdk.mjs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { brotliDecompressSync, gzipSync, zstdCompressSync } from 'node:zlib'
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
  const builder = 'scripts/build-static.mjs'
  const paths = new Set(pack.files.map((f) => f.path))
  const expectedPaths = new Set([
    ...distFiles,
    builder,
    'package.json',
    'LICENSE',
    'THIRD_PARTY_NOTICES.txt',
    'CHANGELOG.md',
    'README.md',
    'README.zh-CN.md',
    'GOALS.md',
    'ROADMAP.md',
    'CONTRIBUTING.md',
    'examples/worker/index.html',
    'examples/worker/worker.js',
    ...['api', 'architecture', 'codex-rollout', 'guide.en', 'migration', 'native', 'validation'].map(
      (name) => 'docs/' + name + '.md'
    )
  ])
  assert.deepEqual(paths, expectedPaths, 'npm tarball differs from the SDK file list')
  writeFileSync(join(cwd, 'package.json'), '{"type":"module","private":true}')
  run('npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + pack.filename)
  writeFileSync(
    join(cwd, 'app.ts'),
    `
    import { createEngine, createTimeline, type Summary } from '@winrisef/codex-session'
    import { tokenMetrics, archiveEvents, commandRows } from '@winrisef/codex-session/analytics'
    import { analyzeDetail, type SessionParseResult } from '@winrisef/codex-session/audit'
    import { analyzeImage } from '@winrisef/codex-session/images'
    const original = { width:1, height:1, rgba: Uint8Array.of(1,2,3,0) }
    if (!(await analyzeImage(original, {webp:true})).webp) throw Error('images')
    const timeline = await createTimeline()
    import { readFile } from 'node:fs/promises'
    const bytes = await readFile('sample.jsonl')
    const detail: SessionParseResult = (await analyzeDetail(bytes, { shell: false })).result
    if (detail.source.recordCount !== (await timeline.analyze(bytes)).summary.recordCount) throw Error('detail')
    timeline.dispose()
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
    import {createEngine, createSessionDatabase, createSessionTail, summarizeMany, type Summary} from '@winrisef/codex-session'
    import {createTimeline, type TimelineImport,inspectTrace,type TraceReport} from '@winrisef/codex-session'
    import {parseDetail,verifyCompaction,createTraceIndex, type TraceIndex, type SessionParseResult} from '@winrisef/codex-session/audit'
    declare const wasm: WebAssembly.Module
    declare const file: File
    const detail:SessionParseResult=(await parseDetail(file)).result
    const search:TraceIndex = await createTraceIndex(file)
    const hitCount:number = search.search("hello",{limit:0}).total
    search.dispose()
    const equal:boolean=(await verifyCompaction(file)).equal
    const trace:TraceReport = await inspectTrace(file,{wasm,query:'hello'})
    const timeline = await createTimeline({wasm})
    const reports:TimelineImport[] = await timeline.import([{sourceId:'file',input:file}])
    const loaded = await timeline.importFiles([{sourceId:'file',input:file}],{concurrency:'auto',onFile:(i,entry,report)=>{const size:number=entry.size+report.lineCount}})
    const status:string='error' in loaded[0]?loaded[0].error.code:loaded[0].scope
    const physical:number = timeline.query().storage.totalBytes
    const ranked:string = timeline.storageRanking({dateFrom:'2025-01-01',limit:1})[0].sourceId
    timeline.dispose()
    const engine = await createEngine({wasm})
    const s: Summary = await engine.summarize(file.stream())
    const inspection = await engine.inspect({input:file,compression:'zstd'})
    const latency: number | null = inspection.recordedTiming.firstResponse.p95Ms
    const db = await createSessionDatabase({wasm,includeInspection:true})
    await db.import([{sourceId:'a',input:file}])
    const total: number | null = db.query().totalTokens
    db.dispose()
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
  checkDocs(join(cwd, 'node_modules', pack.name), cwd, paths, fixture)
  const web = join(cwd, 'static')
  run(process.execPath, join(root, '..', builder), web)
  for (const name of runtimeFiles) {
    const file = join(web, name)
    const original = readFileSync(join(root, name))
    assert.ok(readFileSync(file).equals(original), name)
    if (name.endsWith('.gz')) assert.ok(!existsSync(file + '.br'), name)
    else assert.ok(brotliDecompressSync(readFileSync(file + '.br')).equals(original), name)
  }
  // The file whitelist cannot catch absolute build paths in panic strings.
  const wasm = Buffer.concat(
    ['session.wasm', 'zstd.wasm', 'images.wasm'].map((name) => readFileSync(join(root, name)))
  )
  for (const path of [homedir(), process.cwd(), process.env.CARGO_HOME].filter(Boolean)) {
    if (path === resolve(path) && path.length > 3)
      assert.ok(!wasm.includes(path), 'local build path embedded in installed WASM')
  }
  const workerScript = `
      import {createEngine, createSessionDatabase, createSessionTail, summarizeMany,createTimeline,timelineFile,createArchive,restoreArchive,indexedRecords,inspectTrace} from './sdk/index.js'
      self.onmessage = async ({data}) => {
        try {
          const engine = await createEngine()
          const file = new File([data], 'test.jsonl')
          const summary = await engine.summarize(file)
          const trace=await inspectTrace(new Blob([JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'hello'}})]),{query:'HELLO'})
          if(trace.messages[0].source.line!==1) throw Error('trace search')
          const analytics=await import('./sdk/audit/analytics.js')
          const audit=await import('./sdk/audit/index.js')
          const {analyzeImage}=await import('./sdk/images.js')
          const copy=await analyzeImage({width:1,height:1,rgba:Uint8Array.of(1,2,3,255)},{webp:true})
          if((await analyzeImage(copy.webp)).hash!==copy.hash)throw Error('image round trip')
          const jobs=['powershell','cmd','bash'].map((shellHint,i)=>({shellHint,command:'git status',id:String(i)}))
          await audit.analyzeShellProcesses(jobs)
          if(jobs.some(job=>job.analysis.commands[0]?.normalizedName!=='git'||job.analysis.notes.some(n=>n.includes('AST'))))throw Error('shell grammars')
          const detail=await audit.parseDetail(file)
          if(analytics.tokenMetrics(detail.result.tokenUsage).total.total!==150||!analytics.deepRules.includes('inline-media'))throw Error('analytics')
          if(detail.result.tokenUsage.total.total!==150 || !(await audit.verifyCompaction(file)).equal)throw Error('audit')
          const processText = String.fromCharCode(0xfeff) + '雪🦀'
          const auditRows=[
            {type:'turn_context',payload:{turn_id:'t',model:'demo',cwd:'/repo'}},
            {type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'one',arguments:{cmd:'cat src/{a,b}.ts; git status',shell:'bash'}}},
            {type:'response_item',payload:{type:'function_call_output',call_id:'one',output:{exit_code:0,output:processText}}},
            {type:'token_usage_record',payload:{turn_id:'t',model:'demo',usage:{input_tokens:2,output_tokens:1,total_tokens:3}}}
          ]
          const rich=new File([auditRows.map(r=>JSON.stringify(r)).join('\\n')],'rich.jsonl')
          const {result:r}=await audit.analyzeDetail(rich)
          if(r.fileAudit.reads.length!==2||r.processes[0].analysis.commands[0].category!=='git'||r.trajectory.findIndex(e=>e.step)!==1)throw Error('audit graph')
          const command=auditRows[1].payload.arguments.cmd
          if(r.processes[0].command!==command||r.processes[0].output!==processText||!r.trajectory.some(e=>e.preview===command))throw Error('detail text')
          const long=new File([JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'x'.repeat(160000)}})],'long.jsonl')
          if((await audit.parseDetail(long)).result.trajectory[0].kind!=='user')throw Error('cross-page message')
          const index=await audit.createTraceIndex(long)
          if(index.search('XXX').total!==1||index.search('missing').total!==0)throw Error('resident search')
          index.dispose()
          const price=audit.estimateApiCost(r.tokenUsage,{unitTokens:1,models:{demo:{rates:{input:1,cachedInput:1,cacheWriteInput:0,output:2}}}})
          if(price?.total!==4)throw Error('price')
          const timeline = await createTimeline()
          const nested=await timeline.analyze(new Blob([JSON.stringify({type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'await tools.read_file({})'}})]))
          if(nested.execCount!==1||nested.executions[0].names[0]!=='read_file')throw Error('exec')
          const stored=["store('fn','cmd=>tools.exec_command({cmd})')","eval(load('fn'))('git status')"].map((input,i)=>JSON.stringify({type:'response_item',payload:{type:'custom_tool_call',call_id:'c'+i,name:'exec',input}})).join('\\n')
          const script=await timeline.analyze(new Blob([stored]))
          if(script.opaqueExecs!==0||script.executions[1].names[0]!=='exec_command')throw Error('stored helper')
          const single=await timeline.analyze(file)
          timeline.put(timelineFile('one',single))
          const dashboard=timeline.query()
          if(dashboard.total.total!==150||dashboard.cacheRate!==20/120||dashboard.outputPerStep!==30)throw Error('timeline')
          if(single.activity.visibleOutputTokens!==20||single.performance.requestCount!==1)throw Error('single metrics')
          const [report]=await timeline.import([{sourceId:'two',input:file}])
          if(report.stepCount!==1 || timeline.query().storage.totalBytes!==file.size*2 || timeline.storageRanking({offset:1})[0].sourceId!=='two')throw Error('timeline import')
          // Verify a real child response. A silent serial fallback would pass a totals-only check.
          const Native = self.Worker
          let remote=0
          self.Worker=class extends Native {
            constructor(...args){
              super(...args)
              this.addEventListener('message',({data})=>{if(data?.entry)remote++})
            }
          }
          // Keep one local read pending until the helper has processed the other File.
          const ready=Promise.withResolvers()
          const local=new Blob([data])
          local.stream=()=>new ReadableStream({async start(controller){
            await ready.promise
            controller.enqueue(data)
            controller.close()
          }})
          const imported=await timeline.importFiles([{sourceId:'x',input:local},{sourceId:'y',input:file}],{
            concurrency:2,signal:AbortSignal.timeout(5000),
            onFile(index){if(index===1) ready.resolve()}
          })
          self.Worker=Native
          if(remote!==1||imported.some(r=>r.stepCount!==1)||timeline.query().total.total!==600)throw Error('parallel timeline import')
          timeline.dispose()
          const uri='data:image/png;base64,YWJj'
          const media=new File([JSON.stringify({type:'compacted',payload:{replacement_history:[{image_url:uri}]}})],'picture.jsonl')
          const scan=await audit.scanSessionCompression(media)
          if(scan.rules.find(r=>r.id==='inline-media').candidateBytes!==uri.length||audit.presetPlan(scan.rows,'deep').get(1)?.length!==2)throw Error('compaction rules')
          const pack=await createArchive([{id:'one',blob:file},{id:'a',blob:media},{id:'b',blob:media}])
          if(pack.duplicateBytes!==uri.length)throw Error('shared image')
          const [restored]=await restoreArchive(pack.blob)
          if(await restored.blob.text()!==await file.text())throw Error('archive')
          const headers=await Array.fromAsync(indexedRecords(restored.blob))
          if(headers.length!==4||(await headers[0].read()).type!=='session_meta')throw Error('headers')
          const overview=await engine.inspect(file)
          const combined=await engine.summarize(file,{includeInspection:true})
          if (overview.inventory.records.event_msg.records!==1 || combined.inspection.inventory.events.token_count.records!==1) throw Error('missing inspection')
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
          const db = await createSessionDatabase()
          let reads = 0
          async function* once() { reads++; yield data }
          await db.import([{sourceId:'a',input:once()},{sourceId:'b',input:file,sizeBytes:1}])
          const totals = [db.query().totalTokens,db.query({model:'model-a'}).totalTokens]
          const first = db.storageRanking({limit:1})[0]
          const steps = db.sessionDetail('a').steps
          db.clear()
          const remaining = db.query().fileCount
          db.dispose()
          self.postMessage({summary,rows,other,many,incremental,reads,totals,first,steps,remaining})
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
  assert.equal(result.reads, 1)
  assert.deepEqual(result.totals, [300, 300])
  assert.deepEqual(result.first, { sourceId: 'a', sizeBytes: fixture.length })
  assert.deepEqual(result.steps, expected.tokenUsage.steps)
  assert.equal(result.remaining, 0)
  assert.equal(result.rows.length, 4)
  assert.equal(result.rows.at(-1).lineEnd, fixture.length)
  // Run the exact example from the installed package, including its controls.
  await page.close()
  server.close()
  const example = join(root, '..', 'examples', 'worker')
  const demo = await serveSdk(
    web,
    readFileSync(join(example, 'worker.js')),
    readFileSync(join(example, 'index.html'))
  )
  server = demo.server
  const ui = await browser.newPage()
  ui.setDefaultTimeout(10000)
  await ui.goto(demo.origin)
  const waitForTotal = async (total) => {
    await ui.waitForFunction(
      (value) => {
        const text = document.querySelector('#result').textContent
        return text.startsWith('{') && JSON.parse(text).totalTokens === value
      },
      total,
      { timeout: 10000 }
    )
  }
  await ui.click('#sample')
  await waitForTotal(400)
  await ui.fill('#model', 'model-a')
  await ui.click('#filter button:first-of-type')
  await waitForTotal(150)
  await ui.click('#clear')
  await waitForTotal(null)
  await ui.setInputFiles('#files', [
    { name: 'demo.jsonl.zst', mimeType: 'application/octet-stream', buffer: zstdCompressSync(fixture) },
    { name: 'demo.jsonl.gz', mimeType: 'application/octet-stream', buffer: gzipSync(fixture) }
  ])
  await waitForTotal(300)
  const measured = JSON.parse(await ui.locator('#result').innerText())
  assert.equal(measured.storage.totalBytes, zstdCompressSync(fixture).length + gzipSync(fixture).length)
  await ui.setInputFiles('#files', join(cwd, 'sample.jsonl'))
  await waitForTotal(150)
  await ui.setInputFiles('#files', { name: 'broken.jsonl', mimeType: 'text/plain', buffer: Buffer.from('!') })
  await ui.getByText('NO_CODEX_RECORDS', { exact: true }).waitFor()
  await ui.click('#sample')
  await waitForTotal(400)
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
