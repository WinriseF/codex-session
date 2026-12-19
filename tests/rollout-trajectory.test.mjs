import assert from 'node:assert/strict'
import { commandSources } from '../dist/audit/analytics.js'
import { commandInput } from '../dist/audit/index.js'
import { call, analyze } from './rollout-helpers.mjs'
import { analyzeDetail, inspectTrace, searchTrace } from '../dist/audit/index.js'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'
async function parse(lines) {
  const file = new File(['\ufeff', lines.map((line) => JSON.stringify(line)).join('\r\n')], 'test.jsonl')
  const { result } = await analyzeDetail(file, { shell: false })
  return { file, ...result }
}
const turn = (turn_id) => ({ type: 'turn_context', payload: { turn_id } })
const user = (text) => ({
  type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
})
const mirror = (message) => ({ type: 'event_msg', payload: { type: 'user_message', message } })
it('pairs mirrored messages in either order within each turn, retaining repeated user prompts and source bytes', async () => {
  const prompt = '蓝色'.repeat(200) + 'last-segment'
  const { trajectory, file } = await parse([
    turn('a'),
    mirror(prompt),
    user(prompt),
    user(prompt),
    mirror(prompt),
    turn('b'),
    user(prompt)
  ])
  const prompts = trajectory.filter((e) => e.kind === 'user')
  assert.deepEqual(
    prompts.map((e) => [e.turn, e.refs.map((r) => r.line)]),
    [
      [1, [3, 2]],
      [1, [4, 5]],
      [2, [7]]
    ]
  )
  assert.ok(!JSON.stringify(trajectory).includes('last-segment'))
  assert.equal((await inspectTrace(file, prompts[0])).message, prompt)
  assert.deepEqual(await searchTrace(file, 'last-segment'), [2, 3, 4, 5, 7])
  assert.ok(!JSON.stringify(await analyze(file)).includes('蓝色'))
})
it('keeps attachment counts while excluding inline images and reasoning from search and previews', async () => {
  const marker = 'hidden-payload'
  const { trajectory, file } = await parse([
    turn('a'),
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: marker.repeat(10000) }]
      }
    },
    { type: 'response_item', payload: { type: 'reasoning', content: marker } },
    { type: 'compacted', payload: { replacement_history: [marker] } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } }
  ])
  assert.deepEqual(
    trajectory.map((e) => e.kind),
    ['context', 'user', 'compact', 'error']
  )
  assert.ok(trajectory[1].preview.includes('1 个附件'))
  assert.ok(!JSON.stringify(trajectory).includes(marker))
  assert.deepEqual(await searchTrace(file, marker), [])
})
it('relates nested arguments to their parent batch and shows one step per reconciled sample', async () => {
  const fixture = readFileSync(new URL('./fixtures/basic-rollout.jsonl', import.meta.url), 'utf8')
  const { file, trajectory, activity } = await parse(
    fixture
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  )
  const child = trajectory.find((e) => e.kind === 'subtool')
  const batch = trajectory.find((e) => e.tool?.name === 'exec')
  assert.equal(child.parentId, batch.id)
  assert.equal(child.preview, 'echo hello')
  const detail = await inspectTrace(file, child)
  assert.equal(JSON.parse(detail.input).cmd, 'echo hello')
  assert.ok(detail.output.includes('Final output'))
  assert.equal(trajectory.filter((e) => e.step).length, activity.metrics.requestCount)
  assert.equal(trajectory.find((e) => e.tool?.name === 'apply_patch')?.preview, 'C:\\demo\\hello.txt')
})
it('links polling to its original execution without inflating logical counts', async () => {
  const call = (name, call_id, args) => ({
    type: 'response_item',
    payload: { type: 'function_call', name, call_id, arguments: args }
  })
  const output = (call_id, output) => ({
    type: 'response_item',
    payload: { type: 'function_call_output', call_id, output }
  })
  const { trajectory, activity } = await parse([
    turn('a'),
    call('exec_command', 'a', { cmd: 'build' }),
    output('a', { session_id: 22 }),
    call('write_stdin', 'b', { session_id: 22 }),
    output('b', { exit_code: 0 })
  ])
  assert.equal(trajectory[2].parentId, trajectory[1].id)
  assert.equal(trajectory[1].tool?.status, 'completed')
  assert.equal(activity.metrics.logicalToolCallCount, 1)
})
it('attaches one usage sample to an assistant even if its mirrored message arrived first', async () => {
  const { trajectory } = await parse([
    turn('a'),
    { type: 'event_msg', payload: { type: 'agent_message', message: 'done' } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
    },
    {
      type: 'token_usage_record',
      payload: {
        response_id: 'r',
        turn_id: 'a',
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 }
      }
    }
  ])
  assert.deepEqual(
    trajectory.map((e) => e.kind),
    ['context', 'assistant']
  )
  assert.deepEqual(
    trajectory[1].refs.map((ref) => ref.line),
    [3, 2, 4]
  )
  assert.equal(trajectory[1].step?.outputTokens, 1)
})
it('命令导出只读取调用记录，保留顺序、重复命令及直接参数，不重复解包同一行', async () => {
  const { file, activity } = await parse([
    user('前置中文🌊'),
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'a', output: 'not a command' }
    },
    call('a', 'exec_command', { cmd: 'cat a.ts' }),
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'b',
        name: 'exec',
        input: "await tools.exec_command({cmd:'rg 中文'}); await tools.exec_command({cmd:'git diff'})"
      }
    },
    call('c', 'shell_command', { command: 'cat a.ts' }),
    call('d', 'write_stdin', { session_id: 42, chars: 'do not export' }),
    {
      type: 'response_item',
      payload: {
        type: 'local_shell_call',
        call_id: 'e',
        action: { type: 'exec', command: ['cat', 'file name.txt'] }
      }
    }
  ])
  const refs = commandSources(activity.tools.toReversed())
  assert.deepEqual(
    refs.map((r) => r.line),
    [3, 4, 5, 7]
  )
  const input = commandInput(file, refs)
  const { result } = await analyzeDetail(input, { shell: false })
  assert.deepEqual(
    result.processes.map((p) => p.command),
    ['cat a.ts', 'rg 中文', 'git diff', 'cat a.ts', 'cat "file name.txt"']
  )
})
it('命令导出保留跨记录辅助函数定义与覆盖，忽略普通消息和命令返回', async () => {
  const exec = (call_id, input) => ({
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec', call_id, input }
  })
  const { file, activity } = await parse([
    exec('define', "store('run','v=>tools.exec_command({cmd:v})')"),
    user('不导出'),
    exec('first', "eval(load('run'))('git status')"),
    exec('update', "store('run',`v=>tools.exec_command({cmd:'cat '+v})`)"),
    exec('second', "eval(load('run'))('a.ts')"),
    exec('end', "text('done')")
  ])
  const refs = commandSources(activity.tools)
  assert.deepEqual(
    refs.map((r) => r.line),
    [1, 3, 4, 5]
  )
  const { result } = await analyzeDetail(commandInput(file, refs), { shell: false })
  assert.deepEqual(
    result.processes.map((p) => p.command),
    ['git status', 'cat a.ts']
  )
})
