// Synthetic workload. Never read a directory or run logged commands.
import assert from 'node:assert/strict'
import { analyzeDetail, createTraceIndex, searchTrace } from '../dist/audit/index.js'
import { zstdCompressSync } from 'node:zlib'

const turns = 1000
const lines = []
const add = (type, payload) => lines.push(JSON.stringify({ type, payload }))
const item = (type, fields) => add('response_item', { type, ...fields })
for (let i = 0; i < turns; i++) {
  const turn_id = String(i)
  add('turn_context', { turn_id, cwd: '/example', model: 'demo' })
  add('event_msg', { type: 'user_message', message: 'inspect' })
  item('message', { role: 'user', content: 'inspect' })
  item('function_call', {
    call_id: 'c' + i,
    name: 'exec_command',
    arguments: { cmd: 'git status\r\n', shell: ['bash', 'powershell', 'cmd'][i % 3] }
  })
  item('function_call_output', { call_id: 'c' + i, output: { exit_code: 0 } })
  item('custom_tool_call', {
    call_id: 'x' + i,
    name: 'exec',
    input: "await tools.read_file({path:'fixture.ts'})"
  })
  item('custom_tool_call_output', { call_id: 'x' + i, output: 'ok' })
  item('message', { role: 'assistant', content: 'done' })
  add('token_usage_record', {
    turn_id,
    response_id: 'r' + i,
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
  })
  add('event_msg', { type: 'task_complete', turn_id })
}
const raw = Buffer.from(lines.join('\n'))
const input = { input: zstdCompressSync(raw), compression: 'zstd' }
const times = []
for (let run = 0; run < 6; run++) {
  const start = performance.now()
  const { result: r } = await analyzeDetail(input)
  const elapsed = performance.now() - start
  assert.equal(r.source.recordCount, lines.length)
  assert.equal(r.processes.length, turns)
  assert.equal(r.activity.tools.length, turns * 3)
  assert.equal(r.trajectory.filter((t) => t.kind === 'user').length, turns)
  assert.equal(r.fileAudit.reads[0].count, turns)
  assert.equal(r.tokenUsage.total.total, turns * 12)
  assert.ok(
    r.processes.every(
      (p) => p.analysis.status === 'complete' && p.analysis.commands[0].normalizedName === 'git'
    )
  )
  if (run) times.push(elapsed)
}
console.log(
  'Audit',
  JSON.stringify({
    records: lines.length,
    bytes: raw.length,
    turns,
    medianMs: +times.sort((a, b) => a - b)[2].toFixed(2),
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024)
  })
)

// Check identical full result sets before reporting repeated-query timings.
// Measure construction separately and include it in the end-to-end total.
const file = new File([raw], 'audit.jsonl')
const queries = ['inspect', 'fixture.ts', 'GIT STATUS', 'no such message', 'done']
const timed = async (fn) => {
  const start = performance.now()
  const value = await fn()
  return [value, performance.now() - start]
}
const warm = await createTraceIndex(file)
warm.search(queries[0])
warm.dispose()
await searchTrace(file, queries[0])
const [index, buildMs] = await timed(() => createTraceIndex(file))
let onceMs = 0,
  queryMs = 0
try {
  for (const query of queries) {
    const [expected, read] = await timed(() => searchTrace(file, query))
    const [result, search] = await timed(() => index.search(query, { limit: 10000 }))
    assert.deepEqual(result, { total: expected.length, lines: expected })
    onceMs += read
    queryMs += search
  }
} finally {
  index.dispose()
}
console.log(
  'Search',
  JSON.stringify({
    records: lines.length,
    queries: queries.length,
    oneShotMs: +onceMs.toFixed(2),
    buildMs: +buildMs.toFixed(2),
    residentQueriesMs: +queryMs.toFixed(2),
    includingBuildMs: +(buildMs + queryMs).toFixed(2)
  })
)

// Selective and common queries exercise the same paging path. Build and
// query costs are reported separately. No host files are needed.
const corpus = new File(
  [
    Array.from({ length: 4096 }, (_, i) =>
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'fixed text '.repeat(128) + (i % 97 === 0 ? '中文 marker' : 'common')
        }
      })
    ).join('\n')
  ],
  'queries.jsonl'
)
const terms = ['中文', 'absent', 'MARKER', 'common', 'a', '文 m']
const repeats = 15
const pages = []
for (const strategy of ['linear', 'trigram']) {
  const [index, build] = await timed(() => createTraceIndex(corpus, { strategy }))
  try {
    const search = (term) => index.search(term, { offset: 1, limit: 20 })
    for (const [i, term] of terms.entries()) {
      const page = search(term)
      if (strategy === 'linear') pages.push(page)
      else assert.deepEqual(page, pages[i])
    }
    const start = performance.now()
    for (let i = 0; i < repeats; i++) for (const term of terms) search(term)
    const ms = performance.now() - start
    console.log(
      'Resident',
      JSON.stringify({
        strategy,
        bytes: corpus.size,
        queries: terms.length * repeats,
        buildMs: +build.toFixed(2),
        queryMs: +ms.toFixed(2)
      })
    )
  } finally {
    index.dispose()
  }
}
