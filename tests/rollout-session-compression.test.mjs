import { presetPlan, compressSessionRecords, scanSessionCompression } from '../dist/audit/index.js'
import { it, describe } from 'node:test'
import assert from 'node:assert/strict'
import { recordPayload } from './rollout-helpers.mjs'
function record(sequence, type, payload) {
  return {
    sequence,
    sourceRef: { line: sequence, byteStart: sequence * 1000, byteEnd: sequence * 1000 + 900 },
    record: { timestamp: `2026-01-01T00:00:${String(sequence).padStart(2, '0')}.000Z`, type, payload }
  }
}
function records() {
  const usage = { total_token_usage: { total_tokens: 100, output_tokens: 20, reasoning_output_tokens: 10 } }
  return [
    record(1, 'compacted', {
      message: 'summary',
      replacement_history: [{ type: 'message', role: 'user', content: 'old context' }]
    }),
    record(2, 'response_item', {
      type: 'reasoning',
      summary: [{ text: 'thinking' }],
      encrypted_content: 'secret-thinking'
    }),
    record(3, 'event_msg', { type: 'agent_reasoning', text: 'thinking mirror' }),
    record(4, 'turn_context', {
      turn_id: 'turn-1',
      cwd: 'C:\\work',
      model: 'gpt-test',
      collaboration_mode: 'large instructions',
      permission_profile: { large: true }
    }),
    record(5, 'event_msg', {
      type: 'token_count',
      info: usage,
      rate_limits: { primary: { used_percent: 10 } }
    }),
    record(6, 'event_msg', {
      type: 'token_count',
      info: usage,
      rate_limits: { primary: { used_percent: 10 } }
    }),
    record(7, 'response_item', {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${'a'.repeat(1000)}` }],
      internal_chat_message_metadata_passthrough: { duplicate: true }
    }),
    record(8, 'response_item', {
      type: 'custom_tool_call_output',
      call_id: 'tool-1',
      output: 'x'.repeat(80_000)
    }),
    record(9, 'world_state', { cwd: 'C:\\work', state: 'snapshot' }),
    record(10, 'event_msg', {
      type: 'thread_settings_applied',
      thread_settings: { instructions: 'runtime settings' }
    })
  ]
}
function file(input) {
  return new File(
    input.map((item) => JSON.stringify(item.record) + '\n'),
    'test.jsonl'
  )
}
async function compress(input, selections) {
  const { blob, report } = await compressSessionRecords(file(input), selections)
  const records = (await blob.text())
    .trim()
    .split('\n')
    .map((line) => ({ record: JSON.parse(line) }))
  return { records: records.slice(1), report }
}
async function selections(input, rules) {
  const { rows } = await scanSessionCompression(file(input))
  const plan = presetPlan(rows, 'audit')
  return rows.flatMap(({ actions, sequence }) => {
    const selected = rules ? actions.filter((rule) => rules.includes(rule)) : (plan.get(sequence) ?? [])
    return selected.map((ruleId) => ({ sequence, ruleId }))
  })
}
describe('Codex Session compression', () => {
  it('扫描当前 Session 中实际存在的可裁剪内容', async () => {
    const scan = await scanSessionCompression(file(records()))
    const stats = new Map(scan.rules.map((rule) => [rule.id, rule]))
    const nodes = scan.rows
    assert.partialDeepStrictEqual(stats.get('reasoning'), { affectedRecords: 2, occurrences: 2 })
    assert.partialDeepStrictEqual(stats.get('runtime-snapshots'), { affectedRecords: 2, occurrences: 2 })
    assert.partialDeepStrictEqual(stats.get('duplicate-records'), { affectedRecords: 1, occurrences: 1 })
    assert.ok(stats.get('tool-outputs')?.candidateBytes > 0)
    assert.partialDeepStrictEqual(stats.get('inline-media'), { affectedRecords: 1, occurrences: 1 })
    assert.equal(nodes.length, records().length)
    assert.deepEqual(
      nodes.map((node) => node.line),
      records().map((item) => item.sourceRef.line)
    )
    assert.ok(
      ['reasoning', 'user', 'tool-result', 'context', 'token'].every((k) =>
        nodes.map((node) => node.kind).includes(k)
      )
    )
    assert.ok(
      ['inline-media', 'internal-metadata', 'conversation-user'].every((k) =>
        (nodes.find((node) => node.line === 7)?.actions).includes(k)
      )
    )
  })
  it('审计归档保留推理、快照、历史和媒体，仅删除已确认的冗余记录', async () => {
    const input = records()
    const compressed = await compress(input, await selections(input))
    const payloads = compressed.records.flatMap((item) => (item.record ? [recordPayload(item.record)] : []))
    assert.equal(
      payloads.some((payload) => payload.type === 'reasoning' || payload.type === 'agent_reasoning'),
      true
    )
    assert.equal(
      compressed.records.some((item) => item.record?.type === 'world_state'),
      true
    )
    assert.equal(payloads.filter((payload) => payload.type === 'token_count').length, 1)
    assert.partialDeepStrictEqual(
      payloads.find((payload) => payload.type === 'token_count'),
      { info: { total_token_usage: { reasoning_output_tokens: 10 } } }
    )
    const message = payloads.find((payload) => payload.type === 'message')
    assert.match(message.content[0].image_url, /^data:image/)
    assert.ok(!Object.hasOwn(message, 'internal_chat_message_metadata_passthrough'))
    assert.match(payloads.find((payload) => payload.type === 'custom_tool_call_output').output, /^x+$/)
    assert.ok(
      Object.hasOwn(
        recordPayload(compressed.records.find((item) => item.record?.type === 'compacted').record),
        'replacement_history'
      )
    )
    assert.ok(compressed.report.rewrittenRecords > 0)
  })
  it('深度规则替换媒体并截断超长工具输出', async () => {
    const input = records()
    const compressed = await compress(input, await selections(input, ['inline-media', 'tool-outputs']))
    const payloads = compressed.records.flatMap((item) => (item.record ? [recordPayload(item.record)] : []))
    const message = payloads.find((payload) => payload.type === 'message')
    const output = payloads.find((payload) => payload.type === 'custom_tool_call_output')?.output
    assert.ok(message.content[0].image_url.includes('内嵌媒体已裁剪'))
    assert.equal(typeof output, 'string')
    assert.ok(output.length < 80_000)
  })
  it('只清理能够和主消息精确匹配的事件正文', async () => {
    const input = [
      record(1, 'response_item', {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }]
      }),
      record(2, 'event_msg', { type: 'user_message', message: 'hello' }),
      record(3, 'event_msg', { type: 'user_message', message: 'only-event' })
    ]
    const compressed = await compress(input, await selections(input, ['event-messages']))
    const events = compressed.records.flatMap((item) =>
      item.record?.type === 'event_msg' ? [recordPayload(item.record)] : []
    )
    assert.ok(!Object.hasOwn(events[0], 'message'))
    assert.partialDeepStrictEqual(events[1], { message: 'only-event' })
  })
  it('复用共享调用 ID 规范关联工具名称', async () => {
    const input = [
      record(1, 'response_item', {
        type: 'function_call',
        id: 'call-by-id',
        name: 'read_file',
        arguments: '{}'
      }),
      record(2, 'response_item', { type: 'function_call_output', id: 'call-by-id', output: 'done' })
    ]
    const { rows: nodes } = await scanSessionCompression(file(input))
    assert.equal(nodes[0].label, '工具调用 · read_file')
    assert.equal(nodes[1].label, '工具结果 · read_file')
  })
})
it('保留无法解析的行和未选内容，支持先出现的镜像、BOM、CRLF 和无末尾换行', async () => {
  const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '中文' } })
  const message = JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: '中文' }
  })
  const source = new File(['\ufeff' + event + '\r\n\r\nbroken 😃\r\n' + message], 'test.jsonl')
  const { blob, report } = await compressSessionRecords(source, [{ sequence: 1, ruleId: 'event-messages' }])
  assert.deepEqual((await blob.text()).split('\n').slice(1), [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message' } }) + '\r',
    '\r',
    'broken 😃\r',
    message
  ])
  assert.deepEqual([...new Uint8Array(await blob.slice(0, 3).arrayBuffer())], [239, 187, 191])
  assert.partialDeepStrictEqual(report, {
    sourceRecords: 3,
    invalidRecords: 1,
    rewrittenRecords: 1,
    outputBytes: blob.size
  })
})
it('不跨回合去重同文消息，不随正文清除附件', async () => {
  const input = [
    record(1, 'turn_context', { turn_id: 'a' }),
    record(2, 'response_item', { type: 'message', role: 'user', content: '继续' }),
    record(3, 'turn_context', { turn_id: 'b' }),
    record(4, 'event_msg', { type: 'user_message', message: '继续', images: ['data:image/png;base64,AAAA'] }),
    record(5, 'turn_context', { turn_id: 'c' }),
    record(6, 'event_msg', { type: 'user_message', message: '继续' })
  ]
  assert.deepEqual(await selections(input), [])
})
it('保留首次和变化的环境配置及相同总量但不同的 Token 统计', async () => {
  const count = (cached_input_tokens) => ({
    type: 'token_count',
    info: { total_token_usage: { total_tokens: 44, cached_input_tokens } }
  })
  const input = [
    record(1, 'turn_context', { turn_id: 'a', permission_profile: 'A' }),
    record(2, 'turn_context', { turn_id: 'b', permission_profile: 'B' }),
    record(3, 'turn_context', { turn_id: 'c', permission_profile: 'B' }),
    record(4, 'event_msg', count(4)),
    record(5, 'event_msg', count(5))
  ]
  assert.deepEqual(await selections(input), [{ sequence: 3, ruleId: 'runtime-context' }])
})
it('按 UTF-8 字节缩短输出，保留首尾、结构化标识和相邻短文本', async () => {
  const id = 'c'.repeat(80000)
  const input = [
    record(1, 'response_item', {
      type: 'function_call_output',
      call_id: 'a',
      output: { session_id: id, output: '前' + '🌊中文'.repeat(8000) + '后', exit_code: 0 }
    })
  ]
  const result = await compress(input, await selections(input, ['tool-outputs']))
  const output = recordPayload(result.records[0].record).output
  assert.partialDeepStrictEqual(output, { session_id: id, exit_code: 0 })
  assert.ok(!output.output.includes('�'))
  assert.match(output.output, /^前.*\n…\[已省略 .*\]…\n.*后$/)
  assert.ok(Buffer.byteLength(output.output) < 66000)
})
