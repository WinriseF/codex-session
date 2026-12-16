// Identical synthetic corpus and checks in Node and a dedicated module Worker.
import { runBrowserBench } from './benchmark.mjs'

async function measure({ url }) {
  const { createSessionDatabase } = await import(url)
  const count = 100
  const rows = 1000
  const input = new TextEncoder().encode(
    Array.from(
      { length: rows },
      (_, i) =>
        JSON.stringify({
          type: 'token_usage_record',
          payload: { model: 'm' + (i % 4), usage: { total_tokens: 1 } }
        }) + '\n'
    ).join('')
  )
  let reads = 0
  const sources = Array.from({ length: count }, (_, i) => ({
    sourceId: String(i),
    input: () => {
      reads++
      return input
    }
  }))
  const Instance = WebAssembly.Instance
  let memory
  WebAssembly.Instance = class extends Instance {
    constructor(...args) {
      super(...args)
      memory = this.exports.memory
    }
  }
  let db
  try {
    db = await createSessionDatabase()
    const start = performance.now()
    await db.import(sources)
    const importMs = performance.now() - start
    const bytesAfterImport = memory.buffer.byteLength
    const full = db.query()
    if (full.totalTokens !== count * rows || full.fileCount !== count) throw Error('import mismatch')
    // Batch short queries to exceed the browser clock resolution.
    const repeats = 32
    const times = []
    for (let i = 0; i < 110; i++) {
      const before = performance.now()
      for (let j = 0; j < repeats; j++) {
        const result = db.query({ model: 'm' + ((i + j) % 4) })
        if (result.stepCount !== (count * rows) / 4 || result.totalTokens !== result.stepCount)
          throw Error('filter mismatch')
      }
      if (i >= 10) times.push((performance.now() - before) / repeats)
    }
    times.sort((a, b) => a - b)
    if (reads !== count) throw Error('unexpected source reads')
    return {
      repeats,
      files: count,
      steps: count * rows,
      reads,
      importMs,
      medianMs: (times[49] + times[50]) / 2,
      p95Ms: times[94],
      bytesAfterImport,
      bytesAfterQueries: memory.buffer.byteLength
    }
  } finally {
    db?.dispose()
    WebAssembly.Instance = Instance
  }
}

console.log(
  'Node',
  process.version,
  await measure({ url: new URL('../dist/index.js', import.meta.url).href })
)
await runBrowserBench(measure, {})
