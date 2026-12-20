import test from 'node:test'
import assert from 'node:assert/strict'
import { measurePricing } from '../scripts/measure-pricing.mjs'
import { createEngine, createTimeline, timelineSnapshot } from '../dist/index.js'
import { analyzeDetail } from '../dist/audit/index.js'
import { verifyRows } from '../scripts/verify-rows.mjs'

const usage = {
  input_tokens: 11,
  cached_input_tokens: 4,
  cache_write_input_tokens: 1,
  output_tokens: 6,
  reasoning_output_tokens: 2,
  total_tokens: 17
}
function response(id, counts = usage) {
  return { type: 'token_usage_record', payload: { turn_id: 'a', response_id: id, usage: counts } }
}
function mirror(total) {
  return {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: total }, last_token_usage: usage }
    }
  }
}
const data = Buffer.from(
  '\ufeff' +
    [
      { type: 'turn_context', payload: { turn_id: 'a', model: 'test', cwd: '🌏' } },
      null,
      response('first'),
      mirror(17),
      response('first'),
      mirror(34),
      response('second'),
      {
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'x', name: 'read_file', arguments: '{"path":"demo"}' }
      },
      response('compact', { total_tokens: 4 }),
      { type: 'compacted', payload: {} }
    ]
      .map((row) => (row ? JSON.stringify(row) : ''))
      .join('\r\n')
)

async function verify(input, mutate = () => {}) {
  const engine = await createEngine()
  const db = await createTimeline()
  try {
    const analysis = await db.analyze(input)
    const { summary } = analysis
    const index = []
    for await (const batch of engine.scan(input)) index.push(...batch.records)
    const detail = await analyzeDetail(input, { shell: false })
    const pricing = measurePricing(timelineSnapshot('check', analysis), detail)
    mutate(index, summary, detail, pricing)
    // Force a split inside the BOM, a Unicode character, CRLF and JSON keys.
    const chunks = Array.from(input, (b) => Buffer.of(b))
    return await verifyRows(chunks, index, summary, detail, pricing)
  } finally {
    engine.dispose()
    db.dispose()
  }
}

test('independent source verification covers FIFO mirrors, deduplication, hints and byte positions', async () => {
  const { stats, errors } = await verify(data)
  assert.deepEqual(errors, {})
  assert.partialDeepStrictEqual(stats, {
    lines: 10,
    records: 9,
    decodedBytes: data.length,
    directCalls: 1,
    uniqueResponses: 3,
    duplicateResponses: 1,
    unpairedResponses: 0,
    legacyOnlySteps: 0,
    inferred: 1,
    inferredTokens: 4,
    invalid: 0,
    mismatches: 0
  })
  const legacy = Buffer.from(JSON.stringify(mirror(17)) + '\n')
  const single = await verify(legacy)
  assert.equal(single.stats.legacyOnlySteps, 1)
  assert.deepEqual(single.errors, {})
})

test('independent verification detects wrong evidence even when total tokens still agree', async () => {
  const { stats, errors } = await verify(data, (index, summary, detail) => {
    index[0].byteStart++
    index[2].type = 'incorrect'
    const [first, second] = summary.tokenUsage.steps
    first.responseRef = second.responseRef
    first.usage.cachedInput++
    detail.result.activity.tools[0].name = 'incorrect'
    detail.result.tokenUsage.samples[0].sourceRef.byteEnd--
    detail.inferredModels.set(1, 'incorrect')
  })
  assert.equal(stats.unpairedResponses, 1)
  for (const label of [
    'index range',
    'record type',
    'mirror pairing',
    'step counts',
    'direct tool',
    'source range',
    'unmatched hints'
  ])
    assert.ok(errors[label], label)
})

const raw = (...rows) => Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'))
const context = { type: 'turn_context', payload: { turn_id: 'a', model: 'M' } }
const tokens = (n) => ({ input_tokens: n, total_tokens: n })
const legacy = (n, total, extra = {}) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { last_token_usage: tokens(n), total_token_usage: { ...tokens(total), ...extra } }
  }
})
const counted = (id, n) => ({ ...response(id), payload: { ...response(id, tokens(n)).payload, model: 'M' } })

test('reference ledger separates cumulative deficits, excess, reset, cache conflict and missing usage', async () => {
  for (const [rows, expected] of [
    [[], { missingTotals: 1, tokens: 0, steps: 0, pricedSteps: 0 }],
    [[legacy(0, 0)], { missingTotals: 0, tokens: 0, steps: 1, pricedSteps: 1, fullyPricedFiles: 1 }],
    [
      [legacy(10, 10), legacy(10, 15)],
      {
        cumulativeTokens: 15,
        summaryTokens: 15,
        stepTokens: 20,
        tokens: 20,
        unallocatedTokens: 0,
        shortfallTokens: 5,
        pricingConflicts: 1,
        pricedSteps: 0
      }
    ],
    [
      [legacy(10, 10), legacy(10, 25)],
      {
        cumulativeTokens: 25,
        stepTokens: 20,
        tokens: 25,
        unallocatedTokens: 5,
        shortfallTokens: 0,
        pricingConflicts: 0,
        pricedSteps: 2,
        fullyPricedFiles: 0
      }
    ],
    [
      [legacy(10, 10), legacy(4, 4)],
      { cumulativeTokens: 0, summaryTokens: 14, tokens: 14, pricedSteps: 2, fullyPricedFiles: 1 }
    ],
    [[legacy(10, 10, { cached_input_tokens: 1 })], { tokens: 10, pricingConflicts: 1, pricedSteps: 0 }],
    [
      [counted('one', 10), counted('one', 12)],
      { steps: 1, tokens: 10, duplicateResponses: 1, responseConflicts: 1, pricedSteps: 0 }
    ],
    [
      [{ type: 'session_meta', payload: { forked_from_id: 'other' } }, legacy(10, 10)],
      { tokens: 10, pricedSteps: 0 }
    ],
    [
      [counted('one', 1023), counted('two', 1024), response('missing')],
      { steps: 3, pricedSteps: 2, fullyPricedFiles: 0 }
    ],
    [[counted('one', 1023), counted('two', 1024)], { steps: 2, pricedSteps: 2, fullyPricedFiles: 1 }]
  ]) {
    const { stats, errors } = await verify(raw(context, ...rows))
    assert.deepEqual(errors, {}, JSON.stringify(expected))
    assert.partialDeepStrictEqual(stats, expected)
  }
})

test('independent reference rejects altered totals, eligibility, coverage and prices', async () => {
  const { stats, errors } = await verify(
    raw(context, legacy(10, 10), legacy(10, 15)),
    (_, summary, detail, pricing) => {
      summary.tokenUsage.total.total = 20
      summary.tokenUsage.totalRef = summary.tokenUsage.steps[0].sourceRef
      summary.tokenUsage.pricingConflict = undefined
      detail.result.tokenUsage.complete = false
      pricing.tokens = 15
      pricing.stepTokens = 15
      pricing.coverage.priced = 2
      pricing.coverage.cost = 40
      pricing.total = 40
      pricing.priced = 2
    }
  )
  assert.equal(stats.tokens, 20)
  assert.equal(stats.pricingConflicts, 1)
  for (const label of [
    'usage source',
    'cumulative reference',
    'pricing conflict',
    'usage completeness',
    'card totals',
    'bucket totals',
    'priced coverage',
    'bucket cost',
    'estimate coverage',
    'estimate cost'
  ])
    assert.ok(errors[label], label)
})

test('raw timing checks reject substituted row times and changed latency units', async () => {
  const data = raw(
    { type: 'event_msg', payload: { type: 'turn_started', turn_id: 'a', started_at: 1767225600 } },
    context,
    counted('test', 10),
    {
      type: 'event_msg',
      payload: {
        type: 'turn_complete',
        turn_id: 'a',
        started_at: 1767225600,
        completed_at: 1767225601,
        duration_ms: 850,
        time_to_first_token_ms: 5
      }
    }
  )
  assert.deepEqual((await verify(data)).errors, {})
  const { errors } = await verify(data, (_, __, detail) => {
    const [turn] = detail.result.performance.turns
    turn.startedAt = turn.endedAt
    turn.endedAt = undefined
    turn.durationMs = 1000
    turn.firstResponseLatencyMs = 5000
  })
  for (const key of ['turn start seconds', 'turn end seconds', 'turn duration ms', 'first token ms'])
    assert.equal(errors[key], 1)
})
