// In-memory, repeatable input. No disk I/O in the measured data path.
import { execFileSync } from 'node:child_process'
import { serveSdk } from './serve-sdk.mjs'

export function block(width) {
  const line = (prefix) => prefix.padEnd(width - 3, 'x') + '"}\n'
  const step = line('{"type":"token_usage_record","payload":{"usage":{"total_tokens":1}},"pad":"')
  const message = line('{"type":"response_item","payload":{"type":"message"},"pad":"')
  return step + message.repeat(65536 / width - 1)
}

// This entire function also runs inside an isolated browser page and worker.
async function measure({ url, cases }) {
  const now = () => performance.now()
  const start = now()
  const { createEngine } = await import(url)
  const loaded = now()
  const engine = await createEngine()
  const initialized = now()
  const encoder = new TextEncoder()
  const first = engine.scan(encoder.encode(cases[0].data))
  const batch = await first.next()
  const firstBatch = now()
  if (batch.value.records[0].type !== 'token_usage_record') throw Error('first record')
  await first.return()
  const report = {
    importMs: loaded - start,
    initMs: initialized - loaded,
    firstBatchMs: firstBatch - initialized,
    rows: []
  }
  // Capture linear memory without making it part of the SDK's public API.
  const Instance = WebAssembly.Instance
  let memory
  WebAssembly.Instance = class extends Instance {
    constructor(...args) {
      super(...args)
      memory = this.exports.memory
    }
  }
  try {
    for (const { data, mib, width } of cases) {
      const bytes = encoder.encode(data)
      const count = mib * 16
      if (bytes.length !== 65536) throw Error('bad block')
      let heap = 0
      function sample() {
        heap = Math.max(
          heap,
          typeof process === 'object'
            ? process.memoryUsage().heapUsed
            : (performance.memory?.usedJSHeapSize ?? 0)
        )
      }
      async function* input() {
        for (let i = 0; i < count; i++) {
          if (i % 16 === 0) sample()
          yield bytes
        }
      }
      const times = []
      let outputBytes = 0
      for (let i = 0; i <= 5; i++) {
        const start = now()
        const s = await engine.summarize(input())
        const elapsed = now() - start
        sample()
        if (
          s.bytesRead !== count * bytes.length ||
          s.recordCount !== s.bytesRead / width ||
          s.recognizedRecords !== s.recordCount ||
          s.tokenUsage.steps.length !== count ||
          s.tokenUsage.total.total !== count ||
          s.diagnostics.count
        )
          throw Error('summary mismatch')
        if (i) times.push(elapsed)
        else outputBytes = encoder.encode(JSON.stringify(s)).length
      }
      times.sort((a, b) => a - b)
      report.rows.push({
        mib,
        width,
        records: (count * 65536) / width,
        median: times[2],
        min: times[0],
        max: times[4],
        wasm: memory.buffer.byteLength,
        heap: heap || null,
        outputBytes
      })
    }
    return report
  } finally {
    WebAssembly.Instance = Instance
    engine.dispose()
  }
}

const print = (runtime, result) =>
  console.log(
    runtime,
    JSON.stringify(result, (_, v) => (typeof v === 'number' ? +v.toFixed(4) : v))
  )

async function main() {
  const cases = [
    [10, 4096],
    [10, 512],
    [10, 128],
    [100, 4096]
  ].map(([mib, width]) => ({ mib, width, data: block(width) }))
  print(process.version, await measure({ url: new URL('../dist/index.js', import.meta.url).href, cases }))
  for (const { data, mib, width } of cases) {
    const runs = JSON.parse(
      execFileSync(
        'cargo',
        ['run', '--locked', '--release', '--quiet', '--example', 'benchmark', '--', String(mib * 16)],
        { input: data }
      )
    )
    const ordered = (index) => runs.map((row) => row[index]).sort((a, b) => a - b)
    print('Rust', { mib, width, summaryMs: ordered(0), withJsonMs: ordered(1), outputBytes: runs[0][2] })
  }
  await runBrowserBench(measure, { cases }, true)
}

export async function runBrowserBench(run, args, includePage = false) {
  const { chromium } = await import('playwright')
  const script =
    'self.onmessage=({data})=>(' +
    run.toString() +
    ')(data).then(postMessage.bind(self),e=>postMessage({error:String(e)}))'
  const { server, origin } = await serveSdk('dist', script)
  let browser
  try {
    browser = await chromium.launch({
      channel: process.env.CHROME_CHANNEL || 'chrome',
      args: ['--enable-precise-memory-info']
    })
    const page = await browser.newPage()
    await page.goto(origin)
    const input = { url: origin + '/sdk/index.js', ...args }
    const worker = await page.evaluate(
      (data) =>
        new Promise((resolve, reject) => {
          const w = new Worker('/worker.js', { type: 'module' })
          const timer = setTimeout(() => reject(Error('benchmark timeout')), 180000)
          w.onerror = (e) => reject(Error(e.message))
          w.onmessage = ({ data }) => {
            clearTimeout(timer)
            w.terminate()
            if (data.error) reject(Error(data.error))
            else resolve(data)
          }
          w.postMessage(data)
        }),
      input
    )
    print('Worker ' + browser.version(), worker)
    if (includePage) print('Page ' + browser.version(), await page.evaluate(run, input))
  } finally {
    await browser?.close()
    server.close()
  }
}

if (import.meta.main) await main()
