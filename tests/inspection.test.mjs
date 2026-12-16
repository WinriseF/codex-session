import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { createEngine, createSessionDatabase, createSessionTail, summarizeMany } from '../dist/index.js'

test('inspection counts physical rows without interpreting compaction history', async () => {
  const engine = await createEngine()
  const lines = [
    {
      payload: { item: { type: 'CommandExecution', output: 'x'.repeat(65540) }, type: 'item_completed' },
      type: 'event_msg'
    },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', output: '中文' } },
    {
      type: 'compacted',
      payload: { replacement_history: [{ type: 'response_item', payload: { type: 'message' } }] }
    },
    { type: 'other' }
  ].map((x) => JSON.stringify(x))
  const raw = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n\n!')
  const s = await engine.inspect(raw)
  assert.equal(s.recordCount, 5)
  assert.equal(s.invalidRecords, 1)
  assert.equal(s.recognizedRecords, 3)
  assert.equal('tokenUsage' in s, false)
  assert.deepEqual(s.inventory.events.item_completed, { records: 1, bytes: Buffer.byteLength(lines[0]) + 2 })
  assert.deepEqual(s.inventory.completedItems.CommandExecution, s.inventory.events.item_completed)
  assert.equal(s.inventory.responses.custom_tool_call_output.records, 1)
  assert.equal(s.inventory.responses.message, undefined)
  assert.equal(
    Object.values(s.inventory.records).reduce((n, v) => n + v.bytes, 0),
    raw.length - 5
  )
  assert.equal(s.recordedTiming.firstResponse.p95Ms, null)
  async function* chunks() {
    for (let i = 0; i < raw.length; i += 17) yield raw.subarray(i, i + 17)
  }
  for (const input of [
    chunks(),
    { input: gzipSync(raw), compression: 'gzip' },
    new File([zstdCompressSync(raw)], 'check.jsonl.zst')
  ])
    assert.deepEqual(await engine.inspect(input), s)
  engine.dispose()
})

test('timing deduplicates terminal turns and excludes missing or invalid values', async () => {
  const engine = await createEngine()
  const rows = [
    ['t1', 10, 100],
    ['t2', 0, 200],
    ['t3', -1, null],
    ['t1', 80, undefined],
    ['t1', 0.5, Number.MAX_SAFE_INTEGER + 1],
    [null, 200, 500]
  ]
  const input = Buffer.from(
    rows
      .map(([turn_id, time_to_first_token_ms, duration_ms], i) =>
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: i === 2 ? 'turn_aborted' : 'task_complete',
            turn_id,
            time_to_first_token_ms,
            duration_ms
          }
        })
      )
      .join('\n')
  )
  const { recordedTiming: t } = await engine.inspect(input)
  assert.deepEqual(t, {
    terminalTurns: 3,
    missingTurnId: 1,
    firstResponse: { count: 2, averageMs: 40, p50Ms: 0, p95Ms: 80 },
    duration: { count: 2, averageMs: 150, p50Ms: 100, p95Ms: 200 }
  })
  assert.equal((await engine.summarize(input)).inspection, undefined)
  engine.dispose()
})

test('inventory labels have a bounded cardinality and failure leaves the engine reusable', async () => {
  const engine = await createEngine()
  const input = Buffer.from(
    Array.from({ length: 257 }, (_, i) =>
      JSON.stringify({ type: 'event_msg', payload: { type: 'kind' + i } })
    ).join('\n')
  )
  await assert.rejects(engine.inspect(input), { code: 'RESOURCE_LIMIT' })
  assert.equal((await engine.summarize(input)).recordCount, 257)
  engine.dispose()
})

test('combined analysis reads once and preserves snapshot, resident and batch contracts', async () => {
  const input = Buffer.from(
    [
      { type: 'turn_context', payload: { turn_id: 'x', model: 'm' } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange' } } },
      { type: 'token_usage_record', payload: { usage: { total_tokens: 12 } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'x', duration_ms: 120 } }
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  )
  const engine = await createEngine()
  const options = { includeInspection: true }
  const normal = await engine.summarize(input)
  const { inventory, recordedTiming } = await engine.inspect(input)
  const expected = { ...normal, inspection: { inventory, recordedTiming } }
  let reads = 0
  async function* read() {
    reads++
    yield input
  }
  assert.deepEqual(await engine.summarize(read(), options), expected)
  assert.equal(reads, 1)
  for await (const item of summarizeMany([input, input], options)) assert.deepEqual(item.summary, expected)
  const tail = await createSessionTail(options)
  await tail.append(0, input.subarray(0, -3))
  assert.deepEqual(await tail.append(tail.bytesRead, input.subarray(-3)), expected)
  const db = await createSessionDatabase(options)
  await db.import([{ sourceId: 'x', input }])
  assert.deepEqual(db.sessionDetail('x').summary.inspection, expected.inspection)
  db.dispose()
  tail.dispose()
  engine.dispose()
})
