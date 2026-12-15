// Compare the public SDK to a streaming JSON.parse reader on valid LF fixtures.
// Optional: pass a trusted, self-contained ESM bundle of the migration baseline.
import { readFileSync } from 'node:fs'
import { block, runBrowserBench } from './benchmark.mjs'

// Executed unchanged in Node and a fresh desktop module Worker.
async function compare({ url, legacy, blocks, wasm }) {
  const { createEngine } = await import(url)
  wasm ??= await WebAssembly.compileStreaming(fetch(new URL('./session.wasm', url)))
  const engine = await createEngine({ wasm })
  const old = legacy ? await import(legacy) : null

  function fixture(name) {
    if (name === 'paired') {
      const lines = []
      const usage = {
        input_tokens: 120,
        cached_input_tokens: 20,
        cache_write_input_tokens: 0,
        output_tokens: 30,
        reasoning_output_tokens: 10,
        total_tokens: 150
      }
      for (let i = 1; i <= 5000; i++) {
        const turn_id = 't' + i
        const total = { total_tokens: 150 * i }
        const response = {
          type: 'token_usage_record',
          payload: { turn_id, model: 'model-a', response_id: 'r' + i, usage, thread_token_usage: total }
        }
        const event = {
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: usage } }
        }
        lines.push(
          { type: 'turn_context', payload: { turn_id, model: 'model-a', cwd: '/demo' } },
          { type: 'response_item', payload: { type: 'message', content: '中文 🌊 ' + i } },
          ...(i % 2 ? [event, response] : [response, event])
        )
        if (i % 5 === 0) lines.push(response)
      }
      return lines.map((x) => JSON.stringify(x) + '\n').join('')
    }
    if (name === 'media' || name === 'single') {
      const count = name === 'media' ? 16 : 1
      const row = JSON.stringify({
        type: 'compacted',
        payload: {
          replacement_history: [
            { image_url: 'data:image/png;base64,' + 'A'.repeat((64 * 1024 ** 2) / count) }
          ]
        }
      })
      return blocks[4096] + (row + '\n').repeat(count)
    }
    if (name === 'dense') return blocks[128].repeat(160)
    if (name === 'normal') return blocks[4096].repeat(1600)
    return blocks[4096]
  }

  // The corpus has one valid object per line, no BOM and a final LF.
  // Count raw bytes independently of UTF-16, including split Unicode strings.
  async function read(file, visit) {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let offset = 0,
      start = 0,
      line = 0,
      carry = ''
    for await (const chunk of file.stream()) {
      let pos = 0
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, pos)) {
        const text = carry + decoder.decode(chunk.subarray(pos, end))
        const byteEnd = offset + end
        visit(JSON.parse(text), ++line, start, byteEnd)
        carry = ''
        start = byteEnd + 1
        pos = end + 1
      }
      if (pos < chunk.length) carry += decoder.decode(chunk.subarray(pos), { stream: true })
      offset += chunk.length
    }
    if (start !== file.size) throw Error('expected LF')
  }
  async function jsIndex(file) {
    const rows = []
    await read(file, (record, line, byteStart, byteEnd) => {
      rows.push({ line, sequence: line, byteStart, byteEnd, lineEnd: byteEnd + 1, type: record.type })
    })
    return rows
  }
  async function wasmIndex(file) {
    const rows = []
    for await (const { records } of engine.scan(file)) for (const row of records) rows.push(row)
    return rows
  }
  async function jsUsage(file) {
    const records = []
    await read(file, (record, line, byteStart, byteEnd) => {
      // Keep only fields needed by metadata and usage on this fixture set.
      const { type, timestamp, payload } = record
      const keep = type !== 'compacted' && type !== 'response_item'
      records.push({
        sequence: line,
        sourceRef: { line, byteStart, byteEnd },
        record: { type, timestamp, payload: keep ? payload : undefined }
      })
    })
    const { meta, recognizedRecords } = old.collectSessionMetadata(records)
    const diagnostics = []
    const tokenUsage = old.buildTokenUsage(records, false, diagnostics)
    return {
      meta,
      recognizedRecords,
      diagnostics,
      tokenUsage,
      lineCount: records.length,
      recordCount: records.length
    }
  }
  async function full(file) {
    const { records, lineCount } = await old.readJsonlFile(
      file,
      undefined,
      undefined,
      old.projectSummaryRecord
    )
    return old.parseCodexSessionSummary(
      'test',
      undefined,
      { name: file.name, size: file.size, lineCount, lastModified: 0 },
      records
    )
  }
  const summary = (file) => engine.summarize(file)
  function common(s) {
    const u = s.tokenUsage
    return JSON.stringify([
      s.source?.lineCount ?? s.lineCount,
      s.source?.recordCount ?? s.recordCount,
      u.status,
      u.scope,
      u.total.total,
      (u.steps ?? u.samples).map((step) => {
        const n = step.usage ?? step
        return [
          step.turnId,
          step.model,
          step.cwd,
          n.input,
          n.cachedInput,
          n.cacheWriteInput,
          n.output,
          n.reasoningOutput,
          n.total
        ]
      })
    ])
  }
  // Keep the legacy JSON path as a control for index size and JS decoding.
  function bridge(bytes, decode, binary = false) {
    const api = new WebAssembly.Instance(wasm).exports
    const ptr = (binary ? api.begin_v2 : api.begin)(1, 0, 0)
    const decoder = new TextDecoder()
    let length = 0,
      rows = 0
    for (let pos = 0; pos < bytes.length; pos += api.capacity()) {
      const part = bytes.subarray(pos, pos + api.capacity())
      new Uint8Array(api.memory.buffer, ptr, part.length).set(part)
      const size = api.feed(part.length, 0)
      if (size < 0) throw Error('feed failed')
      length += size
      if (size && decode)
        rows += JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), size))).length
    }
    if (api.feed(0, 1) !== 0) throw Error('expected final LF')
    return { length, rows }
  }
  const results = []
  for (const name of ['small', 'dense', 'normal', 'paired', 'media', 'single']) {
    const file = new File([fixture(name)], 'synthetic.jsonl')
    const expected = await jsIndex(file)
    const actual = await wasmIndex(file)
    if (
      expected.length !== actual.length ||
      expected.some((r, i) => Object.keys(r).some((k) => r[k] !== actual[i][k]))
    )
      throw Error('index mismatch ' + name)
    if (old) {
      const a = await jsUsage(file),
        b = await summary(file),
        c = await full(file)
      if (
        common(a) !== common(b) ||
        common(b) !== common(c) ||
        a.recognizedRecords !== b.recognizedRecords ||
        a.tokenUsage.complete !== b.tokenUsage.complete ||
        a.tokenUsage.totalSource !== b.tokenUsage.totalSource ||
        a.diagnostics.length ||
        b.diagnostics.count
      )
        throw Error('summary mismatch ' + name)
    }
    const jobs = { jsIndex, wasmIndex, jsUsage, full, summary }
    const times = {}
    const stats = { name, bytes: file.size, rows: expected.length }
    const groups = [['jsIndex', 'wasmIndex']]
    if (old) groups.push(['jsUsage', 'summary', 'full'])
    if (name === 'dense' || name === 'paired') {
      const data = new Uint8Array(await file.arrayBuffer())
      const { length, rows } = bridge(data, true)
      if (rows !== expected.length || length !== bridge(data, false).length) throw Error('bridge mismatch')
      stats.jsonBytes = length
      stats.binaryBytes = bridge(data, false, true).length
      if (stats.binaryBytes !== expected.length * 28) throw Error('binary size mismatch')
      jobs.raw = () => bridge(data, false)
      jobs.decode = () => bridge(data, true)
      groups.push(['raw', 'decode'])
    }
    // Alternate execution order to avoid giving one implementation the first read.
    for (const group of groups) {
      const repeats = name === 'small' ? 20 : 1
      for (let round = -2; round < 12; round++) {
        for (const key of group) {
          const start = performance.now()
          for (let i = 0; i < repeats; i++) await jobs[key](file)
          const ms = (performance.now() - start) / repeats
          if (round >= 0) (times[key] ??= []).push(ms)
        }
        group.push(group.shift())
      }
    }
    for (const [key, values] of Object.entries(times)) {
      values.sort((a, b) => a - b)
      stats[key] = [values[0], (values[5] + values[6]) / 2, values[11]].map((n) => +n.toFixed(4))
    }
    results.push(stats)
  }
  engine.dispose()
  return results
}

const inputs = {
  blocks: { 128: block(128), 4096: block(4096) },
  legacy: process.argv[2]
    ? 'data:text/javascript;base64,' + readFileSync(process.argv[2]).toString('base64')
    : null
}
const nodeResults = await compare({
  ...inputs,
  wasm: await WebAssembly.compile(readFileSync('dist/session.wasm')),
  url: new URL('../dist/index.js', import.meta.url).href
})
console.log('Node', process.version, JSON.stringify(nodeResults))
await runBrowserBench(compare, inputs)
