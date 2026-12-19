import test from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, createTimeline } from '../dist/index.js'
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
    const { summary } = await db.analyze(input)
    const index = []
    for await (const batch of engine.scan(input)) index.push(...batch.records)
    const detail = await analyzeDetail(input, { shell: false })
    mutate(index, summary, detail)
    // Force a split inside the BOM, a Unicode character, CRLF and JSON keys.
    const chunks = Array.from(input, (b) => Buffer.of(b))
    return await verifyRows(chunks, index, summary, detail)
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
