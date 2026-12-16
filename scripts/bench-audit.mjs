// Synthetic workload. Never read a directory or run logged commands.
import assert from 'node:assert/strict'
import { analyzeDetail } from '../dist/audit/index.js'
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
