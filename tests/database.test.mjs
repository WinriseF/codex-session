import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createSessionDatabase, createEngine } from '../dist/index.js'

const fixture = readFileSync('tests/fixtures/usage.jsonl')
const source = { sourceId: '测试🌊', input: fixture }
const mib = 1024 ** 2

test('one read, one instance, no step serialization until a page is requested', async () => {
  let reads = 0
  const instances = []
  const Instance = WebAssembly.Instance
  WebAssembly.Instance = class extends Instance {
    constructor(...args) {
      super(...args)
      instances.push(this)
    }
  }
  try {
    const db = await createSessionDatabase()
    async function* stream() {
      reads++
      yield fixture.subarray(0, 17)
      yield fixture.subarray(17)
    }
    const progress = []
    await db.import(
      [
        { ...source, input: stream(), sizeBytes: 20 },
        { sourceId: 'second', input: stream() }
      ],
      { onProgress: (i, n) => (progress[i] = n) }
    )
    assert.deepEqual(progress, [fixture.length, fixture.length])
    for (let i = 0; i < 50; i++) {
      const metrics = db.query({ model: 'model-a', project: '/work/demo' })
      assert.equal(metrics.totalTokens, 300)
      assert.equal(metrics.storage.totalBytes, fixture.length + 20)
      assert.equal('steps' in metrics, false)
      assert.equal(db.query({ project: 'missing' }).totalTokens, null)
      assert.equal(db.storageRanking({ limit: 1 })[0].sourceId, 'second')
    }
    assert.equal(reads, 2)
    assert.equal(instances.length, 1)
    const row = db.sessionDetail(source.sourceId)
    row.steps[0].usage.total = 0
    assert.equal(db.query().totalTokens, 300)
    assert.equal(db.remove(source.sourceId), true)
    assert.equal(db.remove(source.sourceId), false)
    assert.equal(db.sessionDetail(source.sourceId), null)
    assert.equal(db.query().fileCount, 1)
    db.clear()
    assert.equal(db.query().fileCount, 0)
    assert.equal(instances.length, 2)
    db.dispose()
    db.dispose()
    assert.throws(() => db.query(), { code: 'DISPOSED' })
    await assert.rejects(db.import([source]), { code: 'DISPOSED' })
  } finally {
    WebAssembly.Instance = Instance
  }
})

test('paged detail equals the normal engine across memory growth, missing and damaged records', async () => {
  const input = Buffer.from(
    'broken\n' +
      Array.from({ length: 2301 }, (_, i) =>
        JSON.stringify({
          type: 'token_usage_record',
          payload: { model: 'm' + (i % 3), usage: { total_tokens: i } }
        })
      ).join('\r\n')
  )
  const engine = await createEngine()
  const full = await engine.summarize(input, { sourceId: 'dense' })
  const db = await createSessionDatabase()
  await db.import([{ sourceId: 'dense', input }])
  const header = db.sessionDetail('dense', { limit: 0 })
  assert.equal(header.stepCount, 2301)
  assert.deepEqual(header.steps, [])
  const steps = []
  for (let i = 0; i < header.stepCount; i += 1000)
    steps.push(...db.sessionDetail('dense', { offset: i, limit: 1000 }).steps)
  header.summary.tokenUsage.steps = steps
  assert.deepEqual(header.summary, full)
  assert.equal(db.query().incompleteCount, 1)
  assert.equal(
    db.query({ model: 'm2' }).stepTotals.total,
    steps.filter((s) => s.model === 'm2').reduce((n, s) => n + s.usage.total, 0)
  )
  assert.equal(db.sessionDetail('dense', { offset: 9999 }).steps.length, 0)
  assert.equal(db.storageRanking({ offset: 20 }).length, 0)
  db.dispose()
  engine.dispose()
})

test('storage boundaries, percentiles, paging, deterministic ties and size replacement', async () => {
  const db = await createSessionDatabase()
  const sizes = [0, 1, 10, 50, 100, 500, 1024, 1024].map((n) => n * mib)
  await db.import(sizes.map((sizeBytes, i) => ({ sourceId: String(i), input: fixture, sizeBytes })))
  const s = db.query().storage
  assert.deepEqual(
    s.buckets.map((b) => b.count),
    [1, 1, 1, 1, 1, 1, 2]
  )
  assert.equal(s.medianBytes, 75 * mib)
  assert.equal(s.largeCount, 4)
  assert.equal(s.p95Bytes, 1024 * mib)
  assert.equal(db.query({ minBytes: mib, maxBytes: 100 * mib }).fileCount, 3)
  assert.deepEqual(
    db.storageRanking({ offset: 1, limit: 2 }).map((x) => x.sourceId),
    ['7', '5']
  )
  await db.import([{ sourceId: '7', input: fixture, sizeBytes: 1 }])
  assert.equal(db.query().fileCount, 8)
  assert.equal(db.query().storage.largeCount, 3)
  db.dispose()
})

test('only fully committed sources survive invalid replacements, limits and cancellation', async () => {
  const db = await createSessionDatabase({ maxSamples: 2 })
  let opened = false
  await assert.rejects(
    db.import([
      source,
      { ...source, input: new Uint8Array() },
      {
        sourceId: 'later',
        input: () => {
          opened = true
          return fixture
        }
      }
    ]),
    { code: 'NO_CODEX_RECORDS' }
  )
  assert.equal(opened, false)
  async function* broken() {
    yield fixture
    throw Error('private')
  }
  await assert.rejects(db.import([{ ...source, input: broken() }]), { code: 'INPUT_READ' })
  const extra = Buffer.from('{"type":"token_usage_record","payload":{"usage":{"total_tokens":90}}}')
  await assert.rejects(db.import([{ ...source, input: Buffer.concat([fixture, extra]) }]), {
    code: 'RESOURCE_LIMIT'
  })
  const stop = new AbortController()
  await assert.rejects(
    db.import([{ ...source, input: extra }], { signal: stop.signal, onProgress: () => stop.abort() }),
    { code: 'ABORTED' }
  )
  assert.equal(db.query().totalTokens, 150)
  await db.import([{ ...source, input: extra }])
  assert.equal(db.query().totalTokens, 90)
  db.dispose()
})

test('busy database rejects reentry and releases a stalled reader on dispose', async () => {
  const db = await createSessionDatabase()
  const input = new ReadableStream()
  const job = db.import([{ ...source, input }])
  assert.throws(() => db.clear(), { code: 'ENGINE_BUSY' })
  assert.throws(() => db.query(), { code: 'ENGINE_BUSY' })
  await assert.rejects(db.import([source]), { code: 'ENGINE_BUSY' })
  db.dispose()
  await assert.rejects(job, { code: 'ABORTED' })
  assert.equal(input.locked, false)
})

test('invalid keys, sizes and page options fail without consuming a source', async () => {
  const db = await createSessionDatabase()
  let opened = 0
  const input = () => {
    opened++
    return fixture
  }
  for (const sourceId of ['', '🌊'.repeat(1025), '\ud800'])
    await assert.rejects(db.import([{ sourceId, input }]), { code: 'RESOURCE_LIMIT' })
  for (const sizeBytes of [-1, NaN, 2 ** 53, 1.1])
    await assert.rejects(db.import([{ ...source, input, sizeBytes }]), { code: 'RESOURCE_LIMIT' })
  assert.equal(opened, 0)
  assert.throws(() => db.sessionDetail('x', { limit: 1001 }), { code: 'RESOURCE_LIMIT' })
  assert.throws(() => db.storageRanking({ offset: -1 }), { code: 'RESOURCE_LIMIT' })
  assert.throws(() => db.query({ minBytes: Infinity }), { code: 'RESOURCE_LIMIT' })
  db.dispose()
})

test('resident budget failure preserves prior data and removing a file restores capacity', async () => {
  // One shared 12-KiB model per file. Logical charges count every reference,
  // so the test exercises the budget without allocating 128 MiB of strings.
  const input = Buffer.from(
    JSON.stringify({ type: 'turn_context', payload: { model: 'x'.repeat(12288) } }) +
      '\n' +
      Array.from({ length: 1000 }, (_, i) =>
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { total_tokens: i + 1 }, last_token_usage: { total_tokens: 1 } }
          }
        })
      ).join('\n')
  )
  const db = await createSessionDatabase()
  await db.import([source])
  let committed = 0
  for (; committed < 14; committed++) {
    try {
      await db.import([{ sourceId: String(committed), input }])
    } catch (e) {
      assert.equal(e.code, 'RESOURCE_LIMIT')
      break
    }
  }
  assert.ok(committed > 0 && committed < 14)
  await assert.rejects(db.import([{ ...source, input }]), { code: 'RESOURCE_LIMIT' })
  assert.equal(db.sessionDetail(source.sourceId).stepCount, 1)
  assert.equal(db.remove('0'), true)
  await db.import([{ ...source, input }])
  assert.equal(db.sessionDetail(source.sourceId, { limit: 0 }).stepCount, 1000)
  db.dispose()
})

test('grouped and high-cardinality queries match step filtering after replacement', async () => {
  const db = await createSessionDatabase()
  for (const cardinality of [4, 50, 2]) {
    const rows = Array.from({ length: 300 }, (_, i) => [
      { type: 'turn_context', payload: { cwd: 'p' + (i % 3), turn_id: 't' + i } },
      { type: 'token_usage_record', payload: { model: 'm' + (i % cardinality), usage: { total_tokens: i } } }
    ]).flat()
    await db.import([{ sourceId: 'a', input: Buffer.from(rows.map((x) => JSON.stringify(x)).join('\n')) }])
    const { steps } = db.sessionDetail('a', { limit: 500 })
    for (const project of ['p0', 'p1', undefined])
      for (const model of ['m0', 'm3', undefined]) {
        const selected = steps.filter((s) => (!project || s.cwd === project) && (!model || s.model === model))
        const result = db.query({ project, model })
        assert.equal(result.stepCount, selected.length)
        assert.equal(
          result.stepTotals.total,
          selected.reduce((sum, s) => sum + s.usage.total, 0)
        )
      }
  }
  db.dispose()
})
