import assert from 'node:assert/strict'
import { estimateApiCost, recordPayload, parse, detail } from './rollout-helpers.mjs'
import { it, describe } from 'node:test'
import { analyzeDetail } from '../dist/audit/index.js'
function tokenRecord(sequence, total, input = 100, cached = 20) {
  return {
    sequence,
    sourceRef: { line: sequence, byteStart: sequence * 10, byteEnd: sequence * 10 + 9 },
    record: {
      timestamp: `2026-01-01T00:00:0${sequence}.000Z`,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: total - input,
            reasoning_output_tokens: 5,
            total_tokens: total
          },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: total - input,
            reasoning_output_tokens: 5,
            total_tokens: total
          },
          model_context_window: 1000
        }
      }
    }
  }
}
describe('上下文压缩用量的模型归属', () => {
  const context = (model, turn_id = 'a') => ({
    type: 'turn_context',
    payload: { model, turn_id, cwd: '/project' }
  })
  const response = {
    type: 'token_usage_record',
    payload: {
      turn_id: 'a',
      response_id: 'r',
      usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 }
    }
  }
  const compact = { type: 'compacted', payload: { message: 'summary' } }
  const read = (rows) =>
    analyzeDetail(
      new File(
        rows.map((row) => JSON.stringify({ ...row, timestamp: '2026-01-01T00:00:00Z' }) + '\n'),
        'hints.jsonl'
      )
    )
  it('允许压缩之前或之后出现同回合的上下文，保留原始样本和计价口径', async () => {
    const ctx = context('gpt-5.4')
    for (const rows of [
      [ctx, response, compact],
      [response, compact, ctx]
    ]) {
      const { result, inferredModels: hints } = await read(rows)
      assert.deepEqual([...hints], [[result.tokenUsage.samples[0].sequence, 'gpt-5.4']])
      assert.equal(result.tokenUsage.samples[0].model, undefined)
      assert.equal(result.tokenUsage.total.total, 35)
      assert.equal(estimateApiCost(result.tokenUsage, 'gpt-5.4'), undefined)
    }
  })
  it('物理空行和缺少显式回合的响应不作为压缩证据', async () => {
    const ctx = context('gpt-5.4')
    const raw = [ctx, response, compact].map((r) => JSON.stringify(r))
    const data = Buffer.from(raw[0] + '\n' + raw[1] + '\n\n' + raw[2])
    assert.equal((await analyzeDetail(data)).inferredModels.size, 0)
    const missing = { ...response, payload: { ...response.payload, turn_id: undefined } }
    assert.equal((await read([ctx, missing, compact])).inferredModels.size, 0)
  })
  it('保留明确型号，排除跨回合、冲突、缺失和非相邻证据', async () => {
    const ctx = context('gpt-5.4')
    const recorded = { ...response, payload: { ...response.payload, model: 'gpt-5.4' } }
    for (const rows of [
      [ctx, recorded, compact],
      [ctx, response, { type: 'event_msg', payload: { type: 'agent_message', message: 'ok' } }, compact],
      [context('gpt-5.4', 'b'), response, compact],
      [response, compact],
      [ctx, response, compact, context('gpt-5')],
      [ctx, response]
    ]) {
      const { result, inferredModels: hints } = await read(rows)
      assert.equal(result.tokenUsage.samples.length, 1)
      assert.equal(hints.size, 0)
    }
  })
})
describe('buildTokenUsage', () => {
  it('使用最后一条累计值并正确拆分缓存', async () => {
    const { tokenUsage: usage, diagnostics } = await parse([
      tokenRecord(1, 120),
      tokenRecord(2, 180, 140, 40)
    ])
    assert.equal(usage.status, 'available')
    assert.partialDeepStrictEqual(usage.total, { total: 180, input: 140, freshInput: 100, cachedInput: 40 })
    assert.equal(usage.samples.length, 2)
  })
  it('累计值下降时按模型步骤重建总量', async () => {
    const { tokenUsage: usage, diagnostics } = await parse([tokenRecord(1, 180, 140), tokenRecord(2, 120)])
    assert.equal(usage.status, 'available')
    assert.equal(usage.totalSource, 'samples')
    assert.equal(usage.total?.total, 300)
    assert.equal(
      diagnostics.some((item) => item.code === 'TOKEN_TOTAL_DECREASED'),
      true
    )
  })
  it('缺失记录不显示零，并保留继承范围标记', async () => {
    const usage = (await detail([{ type: 'session_meta', payload: { forked_from_id: 'parent' } }])).tokenUsage
    assert.partialDeepStrictEqual(usage, { status: 'missing', scope: 'possibly-inherited' })
  })
  it('把请求样本关联到当时的 turn、目录和模型', async () => {
    const context = {
      sequence: 1,
      sourceRef: { line: 1, byteStart: 0, byteEnd: 10 },
      record: {
        type: 'turn_context',
        payload: { turn_id: 'turn-1', cwd: 'C:\\project-a', model: 'gpt-test' }
      }
    }
    const usage = (await parse([context, tokenRecord(2, 120)])).tokenUsage
    assert.partialDeepStrictEqual(usage.samples[0], {
      turnId: 'turn-1',
      cwd: 'C:\\project-a',
      model: 'gpt-test'
    })
  })
})
it('新旧镜像只算一份，重复响应 ID 去重，独立响应保留，累计量不与步骤相加', async () => {
  const old = tokenRecord(3, 120)
  const last = recordPayload(old.record).info
  const response = (sequence, id, usage, turn_id = 't') => ({
    sequence,
    sourceRef: { line: sequence, byteStart: sequence, byteEnd: sequence + 1 },
    record: { type: 'token_usage_record', payload: { response_id: id, turn_id, usage } }
  })
  const first = response(2, 'first', last.last_token_usage)
  const other = response(5, 'compaction', { total_tokens: 30, input_tokens: 30 })
  const context = {
    ...old,
    sequence: 1,
    record: { type: 'turn_context', payload: { turn_id: 't', model: 'gpt-6.1-sol', cwd: '/a' } }
  }
  const records = [context, first, old, { ...first, sequence: 4 }, other]
  const result = (await parse(records)).tokenUsage
  assert.deepEqual(
    result.samples.map((s) => [s.sequence, s.total, s.model]),
    [
      [3, 120, 'gpt-6.1-sol'],
      [5, 30, undefined]
    ]
  )
  assert.equal(result.total?.total, 150)
  assert.equal(estimateApiCost(result, 'gpt-6.1-sol'), undefined)
  assert.equal((await parse([other])).tokenUsage.total?.total, 30)
  assert.equal(
    (await parse([context, old, response(4, 'late', last.last_token_usage)])).tokenUsage.samples.length,
    1
  )
  assert.equal(
    (await parse([context, old, response(4, 'other-turn', last.last_token_usage, 'different')])).tokenUsage
      .samples.length,
    2
  )
  const second = response(6, 'another', last.last_token_usage)
  assert.equal((await parse([...records, second])).tokenUsage.samples.length, 3)
})
