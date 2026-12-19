import assert from 'node:assert/strict'
import { it, describe, after as afterAll } from 'node:test'
import { createTimeline } from '../dist/index.js'
import {
  collectionQuery,
  queryCollection,
  normalizeProjectKey,
  sessionCard,
  UNKNOWN_PROJECT
} from '../dist/audit/analytics.js'
const MiB = 1024 ** 2
const timeline = await createTimeline()
afterAll(() => timeline.dispose())
function sample(total, timestamp, cwd) {
  return {
    input: total - 20,
    freshInput: total - 40,
    cachedInput: 20,
    cacheWriteInput: 0,
    output: 20,
    reasoningOutput: 5,
    total,
    timestamp,
    cwd,
    model: 'gpt-test',
    spanMs: 10_000,
    toolCallCount: 0,
    toolExecutionCount: 0,
    timedToolExecutionCount: 0,
    toolDurationMs: 0
  }
}
function summary(id, samples, recordedTotal) {
  return {
    id: `key-${id}`,
    size: 100,
    cwd: samples.at(-1)?.cwd,
    models: ['gpt-test'],
    samples,
    turns: [],
    startedAt: samples[0]?.timestamp,
    endedAt: samples.at(-1)?.timestamp,
    total: recordedTotal
  }
}
function query(files, filters = {}) {
  timeline.clear()
  for (const entry of files) timeline.put(entry)
  return queryCollection(timeline, filters)
}
function buildCollectionAnalytics(files, filters) {
  return query(files, filters).metrics
}
function summarizeStorage(files) {
  const view = query(files)
  return {
    ...view.metrics.storage,
    ranks: new Map(view.largest.map((id, i) => [id, i + 1])),
    ranked: view.largest
  }
}
describe('session collection analytics', () => {
  it('uses the same normalized project and tie break for file cards and storage', () => {
    const sessions = [
      [undefined, ['/a', '/b', '/b', '/a'], '/b'],
      ['/', ['/a', '/b', '/b', '/a'], '/b'],
      ['   ', ['C:\\Work\\Demo/', 'c:/work/demo', '/a'], 'c:/work/demo'],
      ['/fixed/', ['/a', '/a', '/b'], '/fixed'],
      ['/', ['/', '  ', undefined], UNKNOWN_PROJECT],
      [undefined, [], UNKNOWN_PROJECT]
    ]
    for (const [cwd, dirs, expected] of sessions) {
      const entry = {
        ...summary(
          'sample',
          dirs.map((d) => sample(100, '2026-01-01T00:00:00Z', d)),
          dirs.length * 100
        ),
        cwd
      }
      const card = sessionCard(
        { key: entry.id, file: { name: 'a', size: entry.size, lastModified: 0 } },
        entry,
        { stepCount: dirs.length }
      )
      const metrics = buildCollectionAnalytics([entry])
      assert.equal(metrics.fileProjects[0].key, expected)
      assert.equal(card.primary, expected)
      assert.ok(card.projectKeys.includes(card.primary))
      assert.equal(card.tokens, metrics.total.total)
      assert.equal(card.projectKeys.length, new Set(card.projectKeys).size)
    }
  })
  it('按本地日期和请求当时的项目汇总 Token', () => {
    const sessions = [
      summary(
        'root',
        [
          sample(100, '2026-01-01T10:00:00', 'C:\\work\\alpha'),
          sample(200, '2026-01-02T10:00:00', 'C:\\work\\beta')
        ],
        350
      ),
      summary('child', [sample(500, '2026-01-02T11:00:00', 'C:\\work\\alpha')], 900)
    ]
    const analytics = buildCollectionAnalytics(sessions, {})
    assert.equal(analytics.total.total, 1250)
    assert.equal(analytics.activity.requestCount, 3)
    assert.deepEqual(
      analytics.daily.map((day) => [day.key, day.total]),
      [
        ['2026-01-01', 100],
        ['2026-01-02', 1150]
      ]
    )
    assert.deepEqual(
      analytics.projects.map((project) => [project.key.split('/').at(-1), project.total]),
      [
        ['alpha', 1000],
        ['beta', 250]
      ]
    )
    assert.equal(analytics.unallocatedTokens, 450)
  })
  it('每个选中 rollout 都按自己的累计总量统计', () => {
    const root = summary('root', [sample(100, '2026-01-01T10:00:00', 'C:\\work\\alpha')], 100)
    const child = summary('child', [sample(200, '2026-01-01T11:00:00', 'C:\\work\\alpha')], 900)
    const analytics = buildCollectionAnalytics([root, child], {})
    assert.equal(analytics.total.total, 1000)
    assert.equal(analytics.sourceIds.length, 2)
    assert.equal(analytics.unallocatedTokens, 700)
  })
  it('项目筛选只统计归属于该项目的请求', () => {
    const session = summary('mixed', [
      sample(100, '2026-01-01T10:00:00', 'C:\\work\\alpha'),
      sample(200, '2026-01-02T10:00:00', 'C:\\work\\beta')
    ])
    const analytics = buildCollectionAnalytics([session], {
      projectKey: normalizeProjectKey('C:\\work\\alpha')
    })
    assert.equal(analytics.total.total, 100)
    assert.equal(analytics.activity.requestCount, 1)
    assert.equal(analytics.projects.length, 1)
  })
  it('内部 Session ID 相同的不同 rollout 仍分别统计', () => {
    const first = summary('shared', [sample(100, '2026-01-01T10:00:00', 'C:\\work\\alpha')])
    const second = {
      ...summary('shared', [sample(200, '2026-01-01T11:00:00', 'C:\\work\\alpha')]),
      id: 'second-rollout'
    }
    const analytics = buildCollectionAnalytics([first, second], {})
    assert.equal(analytics.sourceIds.length, 2)
    assert.equal(analytics.total.total, 300)
  })
  it('按筛选后的回合汇总响应性能', () => {
    const session = summary('timed', [sample(100, '2026-01-01T10:00:05', 'C:\\work\\alpha')])
    session.turns = [
      {
        startedAt: '2026-01-01T10:00:00',
        firstResponseLatencyMs: 2000,
        durationMs: 10000,
        endedAt: '2026-01-01T10:00:10',
        cwd: 'C:\\work\\alpha',
        model: 'gpt-test',
        requestCount: 1,
        outputTokens: 20
      }
    ]
    const analytics = buildCollectionAnalytics([session], {
      projectKey: normalizeProjectKey('C:\\work\\alpha')
    })
    assert.partialDeepStrictEqual(analytics.performance, {
      firstResponseP50Ms: 2000,
      averageTurnDurationMs: 10000,
      outputTokensPerSecond: 2
    })
  })
  it('按请求汇总思考比例和工具活动', () => {
    const timedSample = sample(100, '2026-01-01T10:00:05', 'C:\\work\\alpha')
    timedSample.toolCallCount = 2
    timedSample.toolExecutionCount = 1
    timedSample.timedToolExecutionCount = 1
    timedSample.toolDurationMs = 2000
    const session = summary('activity', [timedSample])
    session.turns = [{ durationMs: 10_000, requestCount: 1, outputTokens: 20 }]
    const analytics = buildCollectionAnalytics([session], {})
    assert.partialDeepStrictEqual(analytics.activity, {
      reasoningShareOfOutput: 0.25,
      toolRequestRate: 1,
      logicalToolCallCount: 2,
      toolTimeCoverage: 1,
      toolTimeShare: 0.2
    })
  })
  it('筛选工具占比时使用同一批模型步骤的墙钟分母', () => {
    const previousDay = sample(100, '2026-01-01T23:59:00', 'C:\\work\\alpha')
    previousDay.toolDurationMs = 1000
    const selectedDay = sample(100, '2026-01-02T00:04:00', 'C:\\work\\beta')
    selectedDay.spanMs = 300_000
    selectedDay.toolCallCount = 1
    selectedDay.toolExecutionCount = 1
    selectedDay.timedToolExecutionCount = 1
    selectedDay.toolDurationMs = 60_000
    const session = summary('cross-day', [previousDay, selectedDay])
    session.turns = [
      {
        startedAt: '2026-01-01T23:55:00',
        endedAt: '2026-01-02T00:05:00',
        durationMs: 600_000,
        cwd: 'C:\\work\\alpha',
        model: 'gpt-test',
        requestCount: 2,
        outputTokens: 40
      }
    ]
    const analytics = buildCollectionAnalytics([session], { dateFrom: '2026-01-02', dateTo: '2026-01-02' })
    assert.partialDeepStrictEqual(analytics.activity, {
      observedDurationMs: 300_000,
      toolDurationMs: 60_000,
      toolTimeShare: 0.2
    })
  })
})
it('筛选模型时仅纳入已归属的步骤，累计差额及未知模型不挂到最后一个模型', () => {
  const known = sample(100, '2026-01-01T10:00:00', '/a')
  const unknown = { ...sample(200, '2026-01-01T10:01:00', '/a'), model: undefined }
  const session = summary('mixed', [known, unknown], 350)
  assert.equal(buildCollectionAnalytics([session], {}).total.total, 350)
  assert.partialDeepStrictEqual(buildCollectionAnalytics([session], { model: 'gpt-test' }), {
    total: { total: 100 },
    activity: { requestCount: 1 },
    unallocatedTokens: 0
  })
})
describe('多 Session 文件存储', () => {
  function file(id, bytes, samples = []) {
    const session = summary(id, samples)
    session.size = bytes
    return session
  }
  it('目录超过一页时排名和排序仍覆盖全部文件', () => {
    const files = Array.from({ length: 1003 }, (_, i) => file(String(i), i))
    const { ordered, largest } = query(files, { order: 'smallest' })
    assert.deepEqual(
      ordered,
      files.map((item) => item.id)
    )
    assert.deepEqual(largest, [...ordered].reverse())
  })
  it('空集合不产生虚假的百分位数', () => {
    assert.partialDeepStrictEqual(summarizeStorage([]), {
      totalBytes: 0,
      medianBytes: null,
      p95Bytes: null,
      averageBytes: null,
      largeCount: 0,
      ranked: []
    })
  })
  it('按单个文件统计，区间下限包含边界且总计不重不漏', () => {
    const files = [0, 1, 10, 50, 100, 500, 1024].map((size) => file(String(size), size * MiB))
    const storage = summarizeStorage(files)
    assert.deepEqual(
      storage.buckets.map((item) => item.count),
      [1, 1, 1, 1, 1, 1, 1]
    )
    assert.equal(
      storage.buckets.reduce((sum, b) => sum + b.bytes, 0),
      storage.totalBytes
    )
    assert.partialDeepStrictEqual(storage, {
      totalBytes: 1685 * MiB,
      medianBytes: 50 * MiB,
      largeCount: 3,
      largeBytes: 1624 * MiB
    })
    assert.equal(storage.ranks.get('key-1024'), 1)
    assert.equal(files[0].size, 0)
  })
  it('偶数样本取中间两项均值，P95 取最近秩，统计前五和前十', () => {
    const storage = summarizeStorage(Array.from({ length: 20 }, (_, i) => file(String(i), i + 1)))
    assert.partialDeepStrictEqual(storage, {
      averageBytes: 10.5,
      medianBytes: 10.5,
      p95Bytes: 19,
      top5Bytes: 90,
      top10Bytes: 155
    })
  })
  it('与项目、模型、日期筛选联动，Token 按步骤计，文件按整份计', () => {
    const mixed = file('mixed', MiB, [
      sample(120, '2026-01-01T10:00:00', '/a'),
      sample(200, '2026-01-02T10:00:00', '/b')
    ])
    const small = file('small', MiB - 1, [sample(500, '2026-01-01T12:00:00', '/a')])
    const files = [small, mixed]
    const result = buildCollectionAnalytics(files, {
      model: 'gpt-test',
      dateTo: '2026-01-01',
      projectKey: '/a',
      fileSize: MiB
    })
    assert.equal(result.total.total, 120)
    assert.equal(result.storage.totalBytes, MiB)
    assert.deepEqual(result.fileProjects, [{ key: '/b', bytes: MiB, count: 1 }])
    assert.deepEqual(buildCollectionAnalytics(files, { fileSize: 'underMiB' }).sourceIds, [small.id])
    assert.deepEqual(buildCollectionAnalytics(files, { fileSize: 2 * MiB }).daily, [])
  })
  it('工作目录缺失时按最常见项目归属，无模型步骤的文件也计入总量', () => {
    const s = sample(100, '2026-01-01T10:00:00', '/a')
    const mixed = file('mixed', 10, [s, s, { ...s, cwd: '/b' }])
    mixed.cwd = undefined
    const { fileProjects, storage } = buildCollectionAnalytics([mixed, file('no-tokens', 50)], {})
    assert.deepEqual(fileProjects, [
      { key: '/a', bytes: 10, count: 1 },
      { key: '__unknown_project__', bytes: 50, count: 1 }
    ])
    assert.equal(storage.totalBytes, 60)
  })
  it('排序保持源列表不变，缺失时间排在末尾', () => {
    const a = file('a', 1, [sample(600, '2026-01-01T12:00:00', '/a')])
    const b = file('b', 8, [
      sample(100, '2026-01-02T12:00:00', '/b'),
      sample(100, '2026-01-02T13:00:00', '/b')
    ])
    const c = file('c', 3)
    const files = [c, b, a]
    const orderSessions = (order) =>
      query(files, { order }).ordered.map((id) => files.find((f) => f.id === id))
    assert.deepEqual(orderSessions('newest'), [b, a, c])
    assert.deepEqual(orderSessions('oldest'), [a, b, c])
    assert.deepEqual(orderSessions('tokens'), [a, b, c])
    assert.deepEqual(orderSessions('duration'), [b, a, c])
    assert.deepEqual(orderSessions('steps'), [b, a, c])
    assert.deepEqual(orderSessions('smallest'), [a, c, b])
    assert.deepEqual(orderSessions('largest'), [b, c, a])
  })
})
it('reuses rankings and charts only within the same data revision and filters', () => {
  const first = summary('one', [sample(320, '2026-01-01T12:00:00', '/one')])
  const second = summary('two', [sample(220, '2026-01-02T12:00:00', '/two')])
  query([first, second])
  const usage = new Map()
  const cached = collectionQuery(timeline, usage)
  const base = cached({})
  assert.equal(cached({ order: 'newest' }), base)
  const sorted = cached({ order: 'tokens' })
  assert.equal(sorted.metrics, base.metrics)
  assert.equal(sorted.largest, base.largest)
  assert.equal(sorted.usage, base.usage)
  assert.deepEqual(sorted, queryCollection(timeline, { order: 'tokens' }, usage))
  const range = cached({ dateFrom: '2026-01-02' })
  assert.equal(range.chart, base.chart)
  assert.deepEqual(range.metrics.sourceIds, ['key-two'])
  for (const selection of [
    { projectKey: '/one' },
    { model: 'unknown' },
    { fileSize: 200 },
    { dateTo: '2026-01-01' },
    {}
  ]) {
    assert.deepEqual(cached(selection), queryCollection(timeline, selection, usage))
  }
  timeline.remove('key-two')
  assert.deepEqual(collectionQuery(timeline, usage)({}).metrics.sourceIds, ['key-one'])
})

it('token ranking follows reconciled steps and retains positive unallocated amounts', () => {
  const s = (n) => sample(n, '2026-01-01T12:00:00', '/a')
  const records = [
    summary('decreased', [s(450), s(550)], 200),
    summary('normal', [s(800)], 800),
    summary('remainder', [s(300)], 1100),
    summary('unrecorded', [s(900)])
  ]
  const view = query(records, { order: 'tokens' })
  assert.equal(view.metrics.total.total, 3800)
  assert.equal(view.metrics.unallocatedTokens, 800)
  assert.deepEqual(view.ordered, ['key-remainder', 'key-decreased', 'key-unrecorded', 'key-normal'])
})

it('all collection orders agree with paged ranking after filtering and on legacy wrappers', () => {
  const entries = Array.from({ length: 2027 }, (_, i) => ({
    id: String(i),
    cwd: '/app',
    size: i % 23,
    models: [],
    samples: [],
    turns: [],
    total: i % 31
  }))
  query(entries)
  const legacy = { ...timeline }
  for (const order of ['largest', 'smallest', 'newest', 'oldest', 'duration', 'tokens', 'steps']) {
    const filters = { order, projectKey: '/app', fileSize: 5 }
    const actual = queryCollection(timeline, filters)
    assert.ok(actual.ordered.length > 1000)
    assert.deepEqual(actual, queryCollection(legacy, filters))
    assert.equal(new Set(actual.ordered).size, actual.metrics.sourceIds.length)
  }
})
