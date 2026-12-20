import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTimeline } from '@winrisef/codex-session'

const iso = (day, seconds = 0) => new Date(Date.UTC(2026, 0, day, 0, 0, seconds)).toISOString()
const options = { day: (s) => s.slice(0, 10), project: (cwd) => cwd ?? 'unknown' }

// Source order, file size, start time, step count and token totals vary independently.
function fixture(n) {
  const start = 1 + ((n * 5) % 9)
  const samples = Array.from({ length: (n % 4) + 1 }, (_, i) => {
    const value = n * 10 + i + 1
    return {
      input: value,
      cachedInput: 0,
      cacheWriteInput: 0,
      output: 0,
      reasoningOutput: 0,
      total: value,
      freshInput: value,
      visibleOutput: 0,
      spanMs: null,
      toolCallCount: 0,
      toolExecutionCount: 0,
      timedToolExecutionCount: 0,
      toolDurationMs: 0,
      cwd: 'p' + ((n + i) % 3),
      model: 'm' + ((n + i) % 2),
      timestamp: iso(start + i)
    }
  })
  return {
    id: 's' + String(n).padStart(2, '0'),
    size: 1000 + ((n * 89) % 23) * 10,
    models: [],
    samples,
    turns: [],
    total: samples.reduce((a, x) => a + x.total, 0) + (n % 3),
    startedAt: iso(start),
    endedAt: iso(start + samples.length - 1, (n % 5) + 1)
  }
}

const scores = {
  largest: (f) => f.size,
  smallest: (f) => -f.size,
  steps: (f) => f.samples.length,
  duration: (f) => Date.parse(f.endedAt) - Date.parse(f.startedAt),
  tokens: (f) => f.total,
  newest: (f) => Date.parse(f.startedAt),
  oldest: (f) => -Date.parse(f.startedAt)
}

function* filters() {
  const ranges = [
    {},
    { minBytes: 1010, maxBytes: 1120 },
    { minBytes: 1120, maxBytes: 1220 },
    { minBytes: 1220, maxBytes: 1221 }
  ]
  const periods = [
    {},
    { dateFrom: '2026-01-05', dateTo: '2026-01-07' },
    { dateFrom: '2026-01-09' },
    { dateTo: '2026-01-01' }
  ]
  for (const project of [undefined, 'p0', 'p1', 'p2', 'missing'])
    for (const model of [undefined, 'm0', 'm1', 'missing'])
      for (const size of ranges) for (const date of periods) yield { project, model, ...size, ...date }
}

function verify(db, files) {
  for (const filter of filters()) {
    const { project, model, minBytes, maxBytes, dateFrom, dateTo } = filter
    // Storage includes whole files. A matching project and model may belong
    // to different steps. Usage only includes steps satisfying all criteria.
    const selected = files.filter(
      (f) =>
        (!project || f.samples.some((s) => s.cwd === project)) &&
        (!model || f.samples.some((s) => s.model === model)) &&
        f.size >= (minBytes ?? 0) &&
        f.size < (maxBytes ?? Infinity) &&
        (!dateFrom || f.endedAt.slice(0, 10) >= dateFrom) &&
        (!dateTo || f.startedAt.slice(0, 10) <= dateTo)
    )
    const steps = selected
      .flatMap((f) => f.samples)
      .filter(
        (s) =>
          (!project || s.cwd === project) &&
          (!model || s.model === model) &&
          (!dateFrom || s.timestamp.slice(0, 10) >= dateFrom) &&
          (!dateTo || s.timestamp.slice(0, 10) <= dateTo)
      )
    const totals = project || model || dateFrom || dateTo ? steps : selected
    const result = db.query(filter)
    assert.deepEqual(result.sourceIds, selected.map((f) => f.id).sort())
    assert.equal(
      result.total.total,
      totals.reduce((a, r) => a + r.total, 0)
    )
    assert.equal(result.activity.requestCount, steps.length)
    const sizes = selected.map((f) => f.size).sort((a, b) => b - a)
    const sum = (limit) => sizes.slice(0, limit).reduce((a, b) => a + b, 0)
    assert.equal(result.storage.totalBytes, sum())
    assert.equal(result.storage.top5Bytes, sum(5))
    assert.equal(result.storage.top10Bytes, sum(10))
    for (const [order, score] of Object.entries(scores)) {
      const expected = selected
        .slice()
        .sort((a, b) => score(b) - score(a) || b.size - a.size || a.id.localeCompare(b.id))
        .map((f) => ({ sourceId: f.id, sizeBytes: f.size }))
      const got = []
      for (let offset = 0; offset <= expected.length; offset += 3) {
        const page = db.storageRanking({ ...filter, offset, limit: 3, order })
        assert.ok(page.length <= 3)
        got.push(...page)
      }
      assert.deepEqual(got, expected, JSON.stringify({ order, ...filter }))
    }
  }
}

test('combined filters and seven paged rankings match independent totals across replacements', async (t) => {
  const db = await createTimeline(options)
  t.after(() => db.dispose())
  const files = Array.from({ length: 23 }, (_, i) => fixture(i))
  for (const f of files.slice().reverse()) db.put(f)
  verify(db, files)
  files[7] = { ...fixture(38), id: files[7].id, size: 1999 }
  db.put(files[7])
  verify(db, files)
  assert.throws(() => db.put({ ...files[7], size: -1 }), { code: 'RESOURCE_LIMIT' })
  verify(db, files)
})

test('ties stay in source ID order across pages, including missing dates and zero limits', async (t) => {
  const db = await createTimeline(options)
  t.after(() => db.dispose())
  const ids = Array.from({ length: 37 }, (_, i) => 'id-' + String(i).padStart(2, '0'))
  for (const id of ids.slice().reverse()) db.put({ id, size: 1, models: [], samples: [], turns: [] })
  for (const order of Object.keys(scores)) {
    for (const offset of [0, 1, 9, 15, 36, 37, 0xffffffff]) {
      assert.deepEqual(
        db.storageRanking({ order, offset, limit: 5 }).map((x) => x.sourceId),
        ids.slice(offset, offset + 5)
      )
    }
    assert.deepEqual(db.storageRanking({ order, limit: 0 }), [])
  }
})

test('byte-at-a-time import counts each step once and a replacement drops the old prefix', async (t) => {
  const db = await createTimeline(options)
  const live = db.follow('live')
  t.after(() => {
    live.dispose()
    db.dispose()
  })
  const rows = [
    { type: 'turn_context', payload: { turn_id: 'T', cwd: '/测🦀', model: 'demo' } },
    ...Array.from({ length: 3 }, (_, i) => ({
      type: 'token_usage_record',
      payload: {
        response_id: 'r' + i,
        turn_id: 'T',
        usage: { input_tokens: i + 1, output_tokens: 2, total_tokens: i + 3 }
      }
    }))
  ]
  const input = Buffer.from(
    '\uFEFF' + rows.map((row, i) => JSON.stringify({ ...row, timestamp: iso(1 + i) })).join('\r\n')
  )
  const ends = []
  for (let i = 0; i < input.length; i++) if (input[i] === 13) ends.push(i)
  ends.push(input.length)
  for (let offset = 0; offset < input.length; offset++) {
    await live.append(offset, input.subarray(offset, offset + 1))
    assert.equal(live.bytesRead, offset + 1)
    const steps = Math.max(0, ends.filter((end) => end <= offset + 1).length - 1)
    const metrics = db.query()
    assert.equal(metrics.total.total, [0, 3, 7, 12][steps])
    assert.equal(metrics.activity.requestCount, steps)
  }
  await assert.rejects(live.append(0, input), { code: 'OFFSET_MISMATCH' })
  assert.equal(db.query().total.total, 12)
  live.dispose()
  const replacement = Buffer.from(JSON.stringify(rows.at(-1)))
  await db.import([{ sourceId: 'live', input: replacement }])
  assert.equal(db.query().total.total, 5)
  assert.equal(db.query().storage.totalBytes, replacement.length)
})
