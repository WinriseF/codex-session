import assert from 'node:assert/strict'
import {
  analyzeDetail,
  prepare,
  defaults,
  presetPlan,
  scanSessionCompression,
  compareAudit
} from '../dist/audit/index.js'
const catalog = { unitTokens: 1000000, models: {} }
import { it } from 'node:test'
const message = (extra = {}, role = 'user') => ({
  type: 'response_item',
  payload: { type: 'message', role, content: '继续', ...extra }
})
const mirror = (extra = {}, type = 'user_message') => ({
  type: 'event_msg',
  payload: { type, message: '继续', ...extra }
})
const call = (extra = {}) => ({
  type: 'response_item',
  payload: { type: 'function_call', name: 'read_file', arguments: '{}', ...extra }
})
const metadata = { internal_chat_message_metadata_passthrough: { trace: 'x' } }
function file(records) {
  return new File([records.map((r) => JSON.stringify(r)).join('\n')], 'test.jsonl')
}
async function parse(source) {
  return (await analyzeDetail(source, { shell: false })).result
}
async function audit(records) {
  const source = file(records)
  const scan = await scanSessionCompression(source)
  const { rows } = scan
  const plan = presetPlan(rows, 'audit')
  const { blob } = await prepare(source, scan, { plan, options: defaults, keep: new Map() })
  const output = new File([blob], source.name)
  const before = await parse(source)
  const after = await parse(output)
  const checks = await compareAudit(before, source, after, output, undefined, catalog)
  assert.deepEqual(
    checks.filter((c) => !c.equal),
    []
  )
  return { rows, plan, before, after, output }
}
for (const [role, type] of [
  ['user', 'user_message'],
  ['assistant', 'agent_message']
])
  it('没有回合边界记录时按 %s 消息自己的 turn_id 分隔同文消息'.replace('%s', role), async () => {
    const { rows, plan, before, output } = await audit([
      message({ turn_id: 'a' }, role),
      mirror({ turn_id: 'b' }, type)
    ])
    assert.deepEqual(
      rows.map((r) => r.turn),
      [1, 2]
    )
    assert.deepEqual(
      before.trajectory.map((e) => e.turnId),
      ['a', 'b']
    )
    assert.equal(plan.size, 0)
    assert.ok((await output.text()).includes('"message":"继续"'))
  })
it('先出现的镜像没有 ID 时，沿用主消息的回合并正常去重', async () => {
  const { plan, before } = await audit([mirror(), message({ turn_id: 'a' })])
  assert.deepEqual(
    before.trajectory.map((e) => e.turnId),
    ['a']
  )
  assert.deepEqual([...plan], [[1, ['event-messages']]])
})
for (const key of ['local_images', 'images'])
  it('保留含 %s 引用的事件正文，后续同文副本仍一对一匹配'.replace('%s', key), async () => {
    const { rows, plan, after } = await audit([
      mirror({ [key]: ['/example.png'] }),
      message(),
      message(),
      mirror()
    ])
    assert.deepEqual(
      rows.map((r) => r.mirrorOf),
      [2, undefined, undefined, 3]
    )
    assert.deepEqual([...plan], [[4, ['event-messages']]])
    assert.equal(after.trajectory.length, 2)
  })
it('归档头改变序号时，无 ID 的直接调用和内嵌调用仍可校验', async () => {
  const nested = call({
    type: 'custom_tool_call',
    name: 'exec',
    arguments: undefined,
    input: "await tools.read_file({path:'demo'})"
  })
  const { before, after } = await audit([message(), mirror(), call(), nested])
  assert.equal(before.activity.tools.length, 3)
  assert.notEqual(after.activity.tools[0].callId, before.activity.tools[0].callId)
})
it('透传元数据只从普通消息清理，工具调用原文不变', async () => {
  const tool = call({ call_id: 'c', ...metadata })
  const { output, plan } = await audit([message(metadata), tool])
  assert.deepEqual([...plan], [[1, ['internal-metadata']]])
  assert.ok((await output.text()).includes(JSON.stringify(tool)))
})
it('仍然检出工具调用原文和续接目标的变化', async () => {
  const source = file([
    call({ call_id: 'a' }),
    call({ call_id: 'b' }),
    call({ name: 'write_stdin', call_id: 'c' })
  ])
  const output = file([
    call({ call_id: 'a', arguments: '{"path":"other"}' }),
    call({ call_id: 'b' }),
    call({ name: 'write_stdin', call_id: 'c' })
  ])
  const before = await parse(source)
  const after = await parse(output)
  before.activity.tools[2].continuationTargetId = before.activity.tools[0].id
  after.activity.tools[2].continuationTargetId = after.activity.tools[1].id
  const checks = await compareAudit(before, source, after, output, undefined, catalog)
  assert.deepEqual(
    checks.filter((c) => !c.equal).map((c) => c.label),
    ['工具调用原文', '工具与关联']
  )
})

it('跨页关联与诊断定位使用完整序号，样本字段顺序不改变结果', async () => {
  const source = file(Array.from({ length: 260 }, (_, i) => call({ call_id: 'id' + i })))
  const before = await parse(source)
  const after = structuredClone(before)
  before.activity.tools[0].continuationTargetId = before.activity.tools[259].id
  after.activity.tools[0].continuationTargetId = after.activity.tools[259].id
  after.activity.tools[257].continuationTargetId = after.activity.tools[2].id
  const sample = { input: 1, output: 0, model: 'm', reasoningOutput: 0, sequence: 1 }
  before.tokenUsage.samples = [sample]
  after.tokenUsage.samples = [Object.fromEntries(Object.entries({ ...sample, sequence: 2 }).reverse())]
  after.diagnostics.push({ code: 'SYNTHETIC', severity: 'warning' })
  const checks = await compareAudit(before, source, after, source)
  assert.deepEqual(
    checks.filter((c) => !c.equal).map((c) => [c.label, c.difference]),
    [
      ['工具与关联', 258],
      ['解析诊断', before.diagnostics.length + 1]
    ]
  )
})

it('大工具调用按页核对，能检出最后一页的等长替换', async () => {
  const large = 'a'.repeat(1024 * 1024)
  const source = file([call({ arguments: large + 'x' })])
  const output = file([call({ arguments: large + 'y' })])
  const before = await parse(source)
  const after = await parse(output)
  for (const input of [source, output]) {
    const slice = input.slice.bind(input)
    input.slice = (...args) => {
      const body = slice(...args)
      body.arrayBuffer = () => assert.fail('cannot read a multi-page tool call at once')
      body.text = () => assert.fail('cannot decode a multi-page tool call at once')
      return body
    }
  }
  const result = await compareAudit(before, source, after, output)
  const check = result.find((c) => c.label === '工具调用原文')
  assert.equal(check.equal, false)
  assert.equal(check.difference, 1)
})
