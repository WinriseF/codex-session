import test from 'node:test'
import assert from 'node:assert/strict'
import { createTimeline, timelineSnapshot } from '../dist/index.js'
import {
  analyzeDetail,
  defaults,
  estimateApiCost,
  searchFile,
  exportCommands,
  prepare,
  scanSessionCompression,
  usageBuckets,
  verifyCompaction,
  verifyPrepared
} from '../dist/audit/index.js'
import {
  priceCoverage,
  commandSources,
  queryCollection,
  sessionCard,
  summarizePerformance,
  UNKNOWN_PROJECT
} from '../dist/audit/analytics.js'
import { call, analyze } from './rollout-helpers.mjs'

const file = (...rows) =>
  new File(
    rows.map(
      (row, i) =>
        JSON.stringify({ timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), ...row }) + '\n'
    ),
    'synthetic.jsonl'
  )
const item = (type, payload) => ({ type, payload })
const event = (type, fields) => item('event_msg', { type, ...fields })
const context = (turn_id = 'a') => item('turn_context', { turn_id, model: 'M', cwd: '/demo' })
const result = (call_id, output) => item('response_item', { type: 'function_call_output', call_id, output })
const run = (id, name) => call(id, 'exec_command', { cmd: 'cat ' + name })
const counts = (input_tokens, output_tokens = 0) => ({
  input_tokens,
  output_tokens,
  total_tokens: input_tokens + output_tokens
})
const sample = (last_token_usage, total_token_usage = last_token_usage) =>
  event('token_count', { info: { last_token_usage, total_token_usage } })
const catalog = {
  unitTokens: 1,
  models: { M: { rates: { input: 1, cachedInput: 0, cacheWriteInput: 1, output: 2 } } }
}

test('reused call IDs keep distinct process evidence and file outcomes', async () => {
  const input = file(
    context(),
    run('same', 'a.txt'),
    result('same', { exit_code: 0, output: 'one' }),
    run('same', 'b.txt'),
    result('same', { exit_code: 1, output: 'two' })
  )
  const { result: r } = await analyzeDetail(input)
  assert.deepEqual(
    r.fileAudit.reads.map((f) => [f.path, f.occurrences[0].status]),
    [
      ['/demo/a.txt', 'completed'],
      ['/demo/b.txt', 'failed']
    ]
  )
  const { result: raw } = await analyzeDetail(input, { shell: false })
  assert.deepEqual(
    raw.processes.map((p) => [p.output, p.exitCode, p.sourceRefs.map((r) => r.line)]),
    [
      ['one', 0, [2, 3]],
      ['two', 1, [4, 5]]
    ]
  )
  for (const rows of [raw.processes, raw.activity.tools]) assert.equal(new Set(rows.map((r) => r.id)).size, 2)
  assert.ok(r.diagnostics.some((d) => d.code === 'DUPLICATE_TOOL_CALL'))
})
test('overlapping duplicate IDs do not claim an ambiguous result', async () => {
  const input = file(context(), run('x', 'a'), run('x', 'b'), result('x', { exit_code: 0 }))
  const { result: r } = await analyzeDetail(input, { shell: false })
  assert.deepEqual(
    r.processes.map((p) => p.status),
    ['unknown', 'unknown']
  )
  assert.equal((await analyze(input)).unlinkedResults, 1)
})
test('command text cannot change structured failures or inject a continuation after output starts', async () => {
  const failed = file(
    context(),
    run('a', 'a.txt'),
    result('a', { status: 'failed', output: 'log reports exit code 0' })
  )
  const { result: r } = await analyzeDetail(failed)
  assert.equal(r.fileAudit.reads[0].occurrences[0].status, 'failed')
  for (const header of ['Output:', 'Final output:']) {
    const input = file(
      context(),
      run('a', 'a'),
      result(
        'a',
        'Process exited with code 0\n' +
          header +
          '\nProcess running with session ID 99\nWall time: 80 seconds'
      ),
      call('w', 'write_stdin', { session_id: 99 }),
      result('w', { exit_code: 1 })
    )
    const a = await analyze(input)
    assert.equal(a.unlinkedContinuations, 1)
    assert.equal(a.executions[0].durationMs, 1000)
    const { result: r } = await analyzeDetail(input, { shell: false })
    assert.equal(r.processes[0].status, 'completed')
    assert.deepEqual(r.processes[0].continuationCallIds, [])
  }
})
test('closing an older turn does not change the active tool and step owner', async () => {
  for (const end of ['turn_aborted', 'task_complete']) {
    const input = file(
      context(),
      context('b'),
      event(end, { turn_id: 'a' }),
      run('c', 'a'),
      result('c', { exit_code: 0 }),
      sample(counts(9))
    )
    const a = await analyze(input)
    assert.equal(a.executions[0].turnId, 'b')
    assert.equal(a.requests[0].toolCallCount, 1)
    const { result: r } = await analyzeDetail(input, { shell: false })
    assert.equal(r.activity.requests[0].turnId, 'b')
    assert.equal(r.activity.requests[0].toolCallCount, r.activity.requests[0].toolCallIds.length)
  }
})
test('totals without a split and contradictory classifications do not produce a bill in either snapshot path', async () => {
  const db = await createTimeline()
  try {
    for (const [step, expected] of [
      [sample({ total_tokens: 100 }), undefined],
      [sample(counts(5, 5), counts(10)), undefined],
      [sample(counts(5, 5)), 15]
    ]) {
      const input = file(context(), step)
      const d = await analyzeDetail(input, { catalog })
      assert.equal(d.cost?.total, expected)
      const check = ({ entry, report }) => {
        const card = sessionCard({ file: input, key: 's' }, entry, report)
        const [row] = usageBuckets(entry, card, catalog)
        assert.equal(row.tokens, d.result.tokenUsage.total.total)
        assert.equal(row.priced, Number(expected !== undefined))
        assert.equal(row.cost, expected ?? 0)
      }
      check(timelineSnapshot('s', await db.analyze(input)))
      let captured
      await db.importFiles([{ sourceId: 's', input }], {
        onFile(_, entry, report) {
          captured = { entry, report }
        }
      })
      check(captured)
    }
  } finally {
    db.dispose()
  }
})
test('media verification checks final bytes including unchanged rows, even with a valid edit cache', async () => {
  const images = ['A', 'B', 'C'].map((c) => 'data:image/png;base64,' + c.repeat(1024))
  const msg = (urls) =>
    item('response_item', {
      type: 'message',
      role: 'user',
      content: urls.map((image_url) => ({ type: 'input_image', image_url }))
    })
  const source = file(context(), msg(images.slice(0, 2)), msg(images.slice(2)))
  const scan = await scanSessionCompression(source)
  const edits = { plan: new Map([[2, ['inline-media']]]), keep: new Map([[2, [0]]]), options: defaults }
  const cache = new Map()
  const { blob } = await prepare(source, scan, edits, cache)
  const { result: before } = await analyzeDetail(source)
  const verify = async (output) => verifyPrepared(before, source, output, scan.rows, edits, cache)
  assert.ok((await verify(blob)).every((c) => c.equal))
  const raw = await blob.text()
  for (const img of [images[0], images[2]])
    for (const replacement of [images[1], '']) {
      assert.ok(raw.includes(img))
      await assert.rejects(verify(new Blob([raw.replace(img, replacement)])), /附件/)
    }
})
test('compaction cannot certify a change in usage inheritance without a price catalog', async () => {
  const input = file(item('session_meta', { forked_from_id: 'parent' }), context(), sample(counts(1)))
  const edits = { plan: new Map([[1, ['record']]]), keep: new Map(), options: defaults }
  const checked = await verifyCompaction(input, { edits })
  assert.equal(checked.equal, false)
  assert.ok(checked.checks.some((c) => !c.equal && c.label.includes('Token')))
})
test('out-of-order dates remain selectable and last use compares instants across offsets', async () => {
  const db = await createTimeline({ day: (t) => new Date(t).toISOString().slice(0, 10) })
  try {
    const at = (timestamp, n) => ({
      ...item('token_usage_record', { model: 'M', usage: counts(n) }),
      timestamp
    })
    const input = file(
      context(),
      at('2026-01-02T11:00:00+08:00', 3),
      at('2026-01-02T04:00:00Z', 5),
      at('2026-01-01T01:00:00Z', 2)
    )
    await db.import([{ sourceId: 's', input }])
    const filter = { dateFrom: '2026-01-02', dateTo: '2026-01-02' }
    assert.equal(db.query(filter).total.total, 8)
    assert.equal(db.storageRanking(filter).length, 1)
    assert.equal(db.query().projects[0].lastUsedAt, '2026-01-02T04:00:00Z')
  } finally {
    db.dispose()
  }
})
test('recorded zero duration is not replaced by timestamp subtraction', async () => {
  const input = file(
    context(),
    sample(counts(4, 2)),
    event('task_complete', { turn_id: 'a', duration_ms: 0 })
  )
  const { result: r, performanceMetrics } = await analyzeDetail(input)
  assert.equal(r.performance.turns[0].durationMs, 0)
  assert.equal(performanceMetrics.completedTurnCount, 0)
  assert.deepEqual(summarizePerformance(r.performance.turns), performanceMetrics)
})
test('a new turn does not inherit the previous turn model or directory', async () => {
  const input = file(
    context(),
    sample(counts(1)),
    event('task_started', { turn_id: 'b' }),
    item('turn_context', { turn_id: 'b' }),
    run('c', 'a'),
    sample(counts(2), counts(3))
  )
  const { result: r, cost } = await analyzeDetail(input, { catalog, shell: false })
  assert.equal(r.tokenUsage.samples[1].turnId, 'b')
  assert.equal(r.tokenUsage.samples[1].model, undefined)
  assert.equal(r.tokenUsage.samples[1].cwd, undefined)
  assert.equal(r.processes[0].cwd, undefined)
  assert.equal(cost, undefined)
  const a = await analyze(input)
  assert.equal(a.turns.find((t) => t.id === 'b').model, null)
})
test('conflicting response IDs count once, mark incomplete and disable pricing', async () => {
  const response = { turn_id: 'a', model: 'M', response_id: 'same', usage: counts(3) }
  for (const conflict of [{ usage: counts(4) }, { model: 'N' }, { turn_id: 'b' }, {}]) {
    const input = file(
      context(),
      item('token_usage_record', response),
      item('token_usage_record', { ...response, ...conflict })
    )
    const { result: r, cost } = await analyzeDetail(input, { catalog })
    const valid = Object.keys(conflict).length === 0
    assert.equal(r.tokenUsage.complete, valid)
    assert.equal(r.tokenUsage.total.total, 3)
    assert.equal(r.tokenUsage.samples.length, 1)
    assert.equal(cost?.total, valid ? 3 : undefined)
    assert.equal(
      r.diagnostics.find((d) => d.code === 'TOKEN_RESPONSE_CONFLICT')?.sourceRef.line,
      valid ? undefined : 3
    )
  }
})
test('script headers preserve structured process results and proven printed IDs only', async () => {
  const script = (input) =>
    item('response_item', { type: 'custom_tool_call', call_id: 'x', name: 'exec', input })
  const command = "const r=await tools.exec_command({cmd:'example'});"
  const header = { text: 'Script completed\nWall time: 0.125 seconds\nOutput:\n' }
  for (const [code, body, linked] of [
    [
      'text(r)',
      JSON.stringify({ chunk_id: 'chunk', session_id: 73, output: 'exit code 0', wall_time_seconds: 3 }),
      true
    ],
    ['text(r.session_id)', '73', true],
    ['text(r.output)', '73', false],
    ['text(r.output)', 'Process running with session ID 73', false],
    ['text(r.output)', '{"session_id":73}', false]
  ]) {
    const input = file(
      context(),
      script(command + code),
      result('x', [header, { text: body }]),
      call('w', 'write_stdin', { session_id: 73 })
    )
    const a = await analyze(input)
    const { result: r } = await analyzeDetail(input, { shell: false })
    assert.equal(a.unlinkedContinuations, linked ? 0 : 1)
    assert.equal(a.executions[0].durationMs, 125)
    assert.deepEqual(r.processes[0].continuationCallIds, linked ? ['w'] : [])
  }
})
test('the script completing is not proof that its command exited successfully', async () => {
  const script = item('response_item', {
    type: 'custom_tool_call',
    call_id: 'x',
    name: 'exec',
    input: "text(await tools.exec_command({cmd:'example'}))"
  })
  const header = { text: 'Script completed\nWall time: 0.125 seconds\nOutput:\n' }
  const printed = (exit_code) =>
    JSON.stringify({ chunk_id: 'chunk', exit_code, output: 'exit code 0', wall_time_seconds: 0.1 })
  for (const [body, status, code] of [
    [printed(1), 'failed', 1],
    [printed(0), 'completed', 0],
    ['exit code 0', 'unknown', undefined],
    [printed(0) + '\n' + printed(1), 'unknown', undefined]
  ]) {
    const input = file(context(), script, result('x', [header, { text: body }]))
    const { result: r } = await analyzeDetail(input, { shell: false })
    assert.equal(r.processes[0].status, status)
    assert.equal(r.processes[0].exitCode, code)
    assert.equal(r.activity.tools[1].status, status)
  }
})

test('script result evidence depends on the printed value, including early results', async () => {
  const invoke = "tools.exec_command({cmd:'cat demo.txt'})"
  const command = 'const r=await ' + invoke + ';'
  const header = { text: 'Script completed\nWall time: 0.125 seconds\nOutput:\n' }
  const output = (fields) =>
    result('x', [
      header,
      { text: JSON.stringify({ chunk_id: 'chunk', output: 'synthetic', wall_time_seconds: 3, ...fields }) }
    ])
  for (const [code, trusted] of [
    ['text(await ' + invoke + ')', true],
    ['text((await ' + invoke + ').output)', false],
    [command + 'text(r)', true],
    [command + 'text(r.output)', false],
    [command + 'const a=r;text(a)', true],
    [command + 'text(other)', false],
    [command + 'if(extra)text(r.output);text(r)', false],
    [
      "store('fn','cmd=>tools.exec_command({cmd})');const r=await eval(load('fn'))('cat demo.txt');text(r)",
      true
    ],
    [command + 'text(r.output);text(r)', false],
    [
      "store('fn','cmd=>tools.exec_command({cmd})');const r=await eval(load('fn'))('cat demo.txt');text(r.output)",
      false
    ]
  ]) {
    const script = item('response_item', {
      type: 'custom_tool_call',
      call_id: 'x',
      name: 'exec',
      input: code
    })
    for (const early of [false, true]) {
      const input = (fields, ...extra) =>
        file(context(), ...(early ? [output(fields), script] : [script, output(fields)]), ...extra)
      const running = input({ session_id: 73 }, call('w', 'write_stdin', { session_id: 73 }))
      const a = await analyze(running)
      const { result: r } = await analyzeDetail(running, { shell: false })
      assert.equal(a.unlinkedContinuations, trusted ? 0 : 1, code)
      assert.equal(a.executions[0].durationMs, 125)
      assert.deepEqual(r.processes[0].continuationCallIds, trusted ? ['w'] : [], code)
      assert.equal(
        r.activity.tools.find((t) => t.callId === 'w').continuationTargetId,
        trusted ? 'tool-x:0' : undefined
      )
      const { result: finished } = await analyzeDetail(input({ exit_code: 0 }))
      assert.equal(finished.fileAudit.reads[0].occurrences[0].status, trusted ? 'completed' : 'unknown', code)
      const { result: failed } = await analyzeDetail(input({ exit_code: 2 }), { shell: false })
      assert.equal(failed.processes[0].exitCode, trusted ? 2 : undefined, code)
      assert.equal(failed.processes[0].status, trusted ? 'failed' : 'unknown', code)
    }
  }
})

test('script print evidence stays local to each batch and provisional result', async () => {
  const exec = (input) =>
    item('response_item', { type: 'custom_tool_call', call_id: 'x', name: 'exec', input })
  const fields = (session_id) => ({ chunk_id: 'chunk', session_id, output: '' })
  const output = (value) => result('x', 'Script completed\nOutput:\n' + JSON.stringify(value))
  const poll = (id) => call('p' + id, 'write_stdin', { session_id: id })
  const command = "const r=await tools.exec_command({cmd:'test'});"
  const db = await createTimeline()
  try {
    for (const whole of [true, false]) {
      const print = whole ? 'text(r)' : 'text(r.output)'
      const previous = whole ? 'text(r.output)' : 'text(r)'
      const rows = [
        context(),
        exec(command + previous),
        output(fields(70)),
        exec(command + print),
        output(fields(73))
      ]
      const input = file(...rows, poll(70), poll(73))
      const { result: r } = await analyzeDetail(input, { shell: false })
      assert.deepEqual(
        r.processes.map((p) => p.continuationCallIds),
        whole ? [[], ['p73']] : [['p70'], []]
      )
      const live = db.follow('stream')
      try {
        const bytes = Buffer.from(await input.arrayBuffer())
        const n = (await file(...rows).arrayBuffer()).byteLength - 1
        await live.append(0, bytes.subarray(0, n))
        const final = await live.append(live.bytesRead, bytes.subarray(n))
        assert.deepEqual(final, await db.analyze(bytes, { sourceId: 'stream' }))
        assert.equal(final.unlinkedContinuations, 1)
        assert.equal(final.executions[0].sourceRefs.at(-1).line, whole ? 3 : 6)
      } finally {
        live.dispose()
      }
      for (const jobs of [
        "[tools.exec_command({cmd:'a'}),tools.exec_command({cmd:'b'})]",
        "['a','b'].map(cmd=>tools.exec_command({cmd}))"
      ]) {
        const batch = file(
          context(),
          exec('const results=await Promise.all(' + jobs + ');for(const r of results)' + print),
          output([fields(70), fields(73)]),
          poll(73)
        )
        const a = await analyze(batch)
        assert.equal(a.unlinkedContinuations, whole ? 0 : 1)
        const { result: r } = await analyzeDetail(batch, { shell: false })
        assert.equal(Boolean(r.activity.tools.at(-1).continuationTargetId), whole)
      }
    }
  } finally {
    db.dispose()
  }
})

test('unknown steps remain selectable without competing for storage in any import path', async () => {
  const input = file(
    ...[
      ['a', '/A', 10],
      ['b', '/', 5]
    ].flatMap(([turn_id, cwd, n]) => [
      item('turn_context', { turn_id, cwd, model: 'M' }),
      item('token_usage_record', { turn_id, model: 'M', usage: counts(n) })
    ])
  )
  for (const project of [undefined, (cwd) => (cwd === '/A' ? 'A' : 'missing')]) {
    const db = await createTimeline({ project })
    try {
      const key = project ? 'missing' : UNKNOWN_PROJECT
      const main = project ? 'A' : '/A'
      const { entry, report } = timelineSnapshot('s', await db.analyze(input))
      const check = () => {
        const all = db.query()
        assert.deepEqual(
          all.projects.map((p) => [p.key, p.total]),
          [
            [main, 10],
            [key, 5]
          ]
        )
        assert.deepEqual(all.fileProjects, [{ key: main, count: 1, bytes: input.size }])
        for (const [project, total] of [
          [key, 5],
          [main, 10]
        ]) {
          const metrics = db.query({ project })
          assert.equal(metrics.total.total, total)
          assert.deepEqual(metrics.sourceIds, ['s'])
          assert.deepEqual(metrics.fileProjects, all.fileProjects)
          assert.deepEqual(
            db.storageRanking({ project }).map((f) => f.sourceId),
            ['s']
          )
          assert.deepEqual(queryCollection(db, { projectKey: project }).ordered, ['s'])
        }
      }
      db.put(entry)
      check()
      db.clear()
      await db.import([{ sourceId: 's', input }])
      check()
      db.clear()
      await db.importFiles([{ sourceId: 's', input }])
      check()
      const card = sessionCard({ file: input, key: 's' }, entry, report)
      assert.equal(card.primary, '/A')
      assert.deepEqual(card.projectKeys.sort(), ['/A', UNKNOWN_PROJECT])
      db.put({ ...entry, total: 18 })
      assert.equal(db.query().unallocatedTokens, 3)
      assert.equal(db.query({ project: key }).total.total, 5)
      assert.equal(db.query({ project: key }).unallocatedTokens, 0)
      db.put({ ...entry, cwd: '/A', samples: [entry.samples[0]], turns: [], total: 10 })
      assert.deepEqual(db.query({ project: key }).sourceIds, [])
      assert.deepEqual(db.storageRanking({ project: key }), [])
    } finally {
      db.dispose()
    }
  }
})

test('missing step directories fall back to the root but explicit blanks retain unknown membership', async () => {
  const db = await createTimeline()
  try {
    const input = file(context(), sample(counts(7)))
    const { entry, report } = timelineSnapshot('s', await db.analyze(input))
    for (const [cwd, unknown] of [
      [undefined, false],
      [null, false],
      ['', true],
      ['   ', true],
      ['/\\', true],
      ['/A/', false]
    ]) {
      const updated = { ...entry, cwd: '/A', samples: [{ ...entry.samples[0], cwd }] }
      db.put(updated)
      const card = sessionCard({ file: input, key: 's' }, updated, report)
      assert.equal(card.primary, '/A')
      assert.equal(card.projectKeys.includes(UNKNOWN_PROJECT), unknown)
      assert.equal(db.query({ project: UNKNOWN_PROJECT }).total.total, unknown ? 7 : 0)
      assert.equal(db.query({ project: '/A' }).total.total, unknown ? 0 : 7)
      assert.equal(usageBuckets(updated, card, catalog)[0].project, unknown ? UNKNOWN_PROJECT : '/A')
    }
  } finally {
    db.dispose()
  }
})

test('legacy totals, observed steps and priced coverage reconcile per file before aggregation', async () => {
  const db = await createTimeline()
  try {
    for (const [key, recorded, conflict, total, unallocated, priced] of [
      ['short', 15, true, 20, 0, 0],
      ['surplus', 25, undefined, 25, 5, 2],
      ['exact', 20, undefined, 20, 0, 2]
    ]) {
      const input = file(context(), sample(counts(10)), sample(counts(10), counts(recorded)))
      const analysis = await db.analyze(input)
      const usage = analysis.summary.tokenUsage
      const detail = await analyzeDetail(input, { catalog })
      assert.equal(usage.stepTotals.total, 20)
      assert.equal(usage.unallocatedTokens, unallocated)
      for (const u of [usage, detail.result.tokenUsage]) {
        assert.equal(u.total.total, recorded)
        assert.equal(u.totalSource, 'cumulative')
        assert.equal(u.complete, true)
        assert.equal(u.pricingConflict, conflict)
      }
      assert.equal(detail.cost?.total, recorded === 20 ? 20 : undefined)
      const check = ({ entry, report }) => {
        assert.equal(entry.pricingConflict, conflict)
        const card = sessionCard({ file: input, key }, entry, report)
        assert.equal(card.recordedTokens, recorded)
        assert.equal(card.tokens, total)
        const coverage = priceCoverage(usageBuckets(entry, card, catalog))
        assert.deepEqual(coverage, { priced, cost: 10 * priced })
      }
      check(timelineSnapshot(key, analysis))
      let captured
      await db.importFiles([{ sourceId: key, input }], {
        onFile(_, entry, report) {
          captured = { entry, report }
        }
      })
      check(captured)
    }
    assert.equal(db.query().total.total, 65)
    assert.equal(db.query().unallocatedTokens, 5)
    assert.equal(db.query({ model: 'M' }).total.total, 60)
    assert.equal(db.storageRanking({ order: 'tokens' })[0].sourceId, 'surplus')
  } finally {
    db.dispose()
  }
})

test('pricing covers model and tier boundaries across pages and honors explicit conflicts', async () => {
  const rates = (n) => ({ input: n, cachedInput: 1, cacheWriteInput: 3, output: 4 })
  const prices = {
    unitTokens: 1,
    models: {
      A: { rates: rates(2), longContext: { minInputTokens: 10, rates: rates(5) } },
      B: { rates: rates(7) }
    }
  }
  const rows = Array.from({ length: 1025 }, (_, i) =>
    item('token_usage_record', {
      model: i === 1024 ? 'B' : 'A',
      usage:
        i === 1023 ? { ...counts(10, 1), cached_input_tokens: 2, cache_write_input_tokens: 1 } : counts(9)
    })
  )
  const input = file(context(), ...rows)
  const detail = await analyzeDetail(input, { catalog: prices, shell: false })
  const expected = 1023 * 18 + (7 * 5 + 2 + 3 + 4) + 9 * 7
  assert.equal(detail.cost.total, expected)
  assert.equal(detail.cost.steps[1023].cumulative, expected - 9 * 7)
  assert.equal(estimateApiCost({ ...detail.result.tokenUsage, pricingConflict: true }, prices), undefined)
  const { entry, report } = timelineSnapshot('s', await analyze(input))
  const card = sessionCard({ file: input, key: 's' }, entry, report)
  assert.deepEqual(priceCoverage(usageBuckets(entry, card, prices)), { priced: 1025, cost: expected })
  const partial = { ...prices, models: { A: prices.models.A } }
  assert.equal(estimateApiCost(detail.result.tokenUsage, partial), undefined)
  assert.deepEqual(priceCoverage(usageBuckets(entry, card, partial)), {
    priced: 1024,
    cost: expected - 9 * 7
  })
})

const processHeader = (n) =>
  'Chunk ID: a\nWall time: 0.0123 seconds\nProcess running with session ID ' + n + '\nOutput:\n'
const exitHeader = (n) =>
  'Chunk ID: b\nWall time: 0.0456 seconds\nProcess exited with code ' + n + '\nOutput:\n'
const poll = (id, n = 73) => call(id, 'write_stdin', { session_id: n, chars: '' })
test('discarded tool text never changes namespaced command output or selective evidence', async () => {
  const exec = (call_id, input) =>
    item('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input })
  const start = processHeader(73) + 'begin'
  const end = exitHeader(3) + 'end'
  const input = file(
    context(),
    exec('x', "text(await tools.mcp__repo__read_file({path:'alpha.txt'}))"),
    result('x', { exit_code: 4, output: 'unused '.repeat(20000) }),
    call('x', 'mcp__repo__exec_command', { cmd: 'cat beta.txt' }),
    result('x', start),
    exec('w', "text(await tools.mcp__repo__write_stdin({session_id:73,chars:''}))"),
    result('w', end),
    result('z', { exit_code: 0, output: 'early' }),
    exec('z', "await tools.mcp__repo__exec_command({cmd:'cat after.txt'})")
  )
  const { result: raw } = await analyzeDetail(input, { shell: false })
  assert.deepEqual(
    raw.processes.map((p) => [p.output, p.exitCode, p.sourceRefs.map((r) => r.line)]),
    [
      [start + '\n' + end, 3, [4, 5, 6, 7]],
      ['early', 0, [9, 8]]
    ]
  )
  const { result: full } = await analyzeDetail(input)
  assert.deepEqual(
    full.fileAudit.reads.map((f) => [f.path, f.occurrences[0].status]),
    [
      ['/demo/after.txt', 'completed'],
      ['/demo/alpha.txt', 'failed'],
      ['/demo/beta.txt', 'failed']
    ]
  )
  assert.deepEqual((await searchFile({ file: input, query: 'beta.txt', mode: 'files' })).lines, [4])
  assert.deepEqual(await exportCommands(input, commandSources(raw.activity.tools)), [
    'cat beta.txt',
    'cat after.txt'
  ])
})

test('a collected exit retires the session before a later poll and permits a new owner', async () => {
  for (const finish of [exitHeader(0), { exit_code: 0 }, { status: 'completed' }]) {
    const input = file(
      context(),
      run('x', 'first.txt'),
      result('x', processHeader(73)),
      poll('w'),
      result('w', finish),
      poll('stale'),
      result('stale', exitHeader(2)),
      run('y', 'second.txt'),
      result('y', processHeader(73)),
      poll('p'),
      result('p', exitHeader(1))
    )
    const a = await analyze(input)
    const { result: r, coverage } = await analyzeDetail(input, { shell: false })
    assert.equal(a.unlinkedContinuations, 1)
    assert.equal(coverage.unlinkedContinuations, 1)
    assert.deepEqual(
      a.executions.map((x) => x.sourceRefs.map((s) => s.line)),
      [
        [2, 3, 4, 5],
        [8, 9, 10, 11]
      ]
    )
    assert.deepEqual(
      r.processes.map((p) => [p.status, p.exitCode, p.continuationCallIds, p.sourceRefs.map((s) => s.line)]),
      [
        ['completed', finish.status ? undefined : 0, ['w'], [2, 3, 4, 5]],
        ['failed', 1, ['p'], [8, 9, 10, 11]]
      ]
    )
    assert.equal(r.activity.tools.find((t) => t.callId === 'stale').continuationTargetId, undefined)
    const { result: full } = await analyzeDetail(input)
    assert.deepEqual(
      full.fileAudit.reads.map((f) => f.occurrences[0].status),
      ['completed', 'failed']
    )
  }
})

test('ambiguous live IDs and mismatched namespaces never select a process', async () => {
  for (const [fields, follow] of [
    [[{ session_id: 73 }, { session_id: 73 }], poll('p')],
    [[{ cell_id: 'c' }, { cell_id: 'c' }], call('p', 'wait', { cell_id: 'c' })],
    [[{ session_id: 73 }], call('p', 'wait', { session_id: 73 })],
    [[{ session_id: 73 }], call('p', 'wait', {})],
    [[{ cell_id: 'c' }], call('p', 'write_stdin', { cell_id: 'c' })],
    [[{ session_id: 73, exit_code: 0 }], poll('p')]
  ]) {
    const data = file(
      context(),
      ...fields.flatMap((f, i) => [run('x' + i, 'file' + i), result('x' + i, f)]),
      follow,
      result('p', exitHeader(2))
    )
    const a = await analyze(data)
    const { result: r, coverage } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, 1)
    assert.equal(coverage.unlinkedContinuations, 1)
    assert.equal(r.activity.tools.at(-1).continuationTargetId, undefined)
    assert.ok(r.processes.every((p) => p.continuationCallIds.length === 0))
  }
})
test('a completed wait retires just its cell, leaving the printed session available until exit', async () => {
  const exec = (call_id, input) =>
    item('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input })
  const complete = (fields) =>
    'Script completed\nWall time 0.1 seconds\nOutput:\n' +
    JSON.stringify({ chunk_id: 'x', output: '', wall_time_seconds: 0.02, ...fields })
  const data = file(
    context(),
    exec('x', "text(await tools.exec_command({cmd:'cat a.txt'}))"),
    result('x', 'Script running with cell ID c\nWall time 0.2 seconds\nOutput:\n'),
    call('w', 'wait', { cell_id: 'c' }),
    result('w', complete({ session_id: 73 })),
    call('stale-cell', 'wait', { cell_id: 'c' }),
    result('stale-cell', 'Script failed'),
    exec('p', "text(await tools.write_stdin({session_id:73,chars:''}))"),
    result('p', complete({ exit_code: 0 })),
    poll('stale')
  )
  const { result: r, coverage } = await analyzeDetail(data, { shell: false })
  assert.equal((await analyze(data)).unlinkedContinuations, 2)
  assert.equal(coverage.unlinkedContinuations, 2)
  assert.deepEqual(r.processes[0].continuationCallIds, ['w', 'p:0'])
  assert.equal(r.processes[0].exitCode, 0)
  assert.equal(r.processes[0].status, 'completed')
})

test('a batch retires only the session that a single poll collected', async () => {
  const many = item('response_item', {
    type: 'custom_tool_call',
    call_id: 'batch',
    name: 'exec',
    input: "text(await Promise.all([tools.exec_command({cmd:'first'}),tools.exec_command({cmd:'second'})]))"
  })
  const outputs = result(
    'batch',
    'Script completed\nWall time 0.1 seconds\nOutput:\n' +
      JSON.stringify(
        [73, 74].map((session_id) => ({ chunk_id: 'c', output: '', wall_time_seconds: 0, session_id }))
      )
  )
  for (const early of [true, false]) {
    const collected = [poll('old'), result('old', exitHeader(0))]
    if (early) collected.reverse()
    const data = file(
      context(),
      many,
      outputs,
      ...collected,
      run('new', 'new.txt'),
      result('new', processHeader(73)),
      poll('current'),
      result('current', exitHeader(3)),
      poll('sibling', 74)
    )
    const a = await analyze(data)
    const { result: r, coverage } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, 0)
    assert.equal(coverage.unlinkedContinuations, 0)
    assert.deepEqual(
      a.executions.map((e) => e.sourceRefs.map((s) => s.line)),
      [
        [2, 3, ...(early ? [5, 4] : [4, 5]), 10],
        [6, 7, 8, 9]
      ]
    )
    assert.deepEqual(
      r.activity.tools.filter((t) => t.name === 'write_stdin').map((t) => t.continuationTargetId),
      ['tool-batch', 'tool-new', 'tool-batch']
    )
    assert.equal(r.activity.tools.find((t) => t.callId === 'new').status, 'failed')
    assert.deepEqual(
      r.processes.map((p) => [p.status, p.continuationCallIds]),
      [
        ['unknown', []],
        ['unknown', []],
        ['failed', ['current']]
      ]
    )
  }
})
test('an ambiguous target cannot resolve separately through the process list', async () => {
  const data = file(
    context(),
    call('missing', 'exec_command', {}),
    result('missing', processHeader(73)),
    run('known', 'known.txt'),
    result('known', processHeader(73)),
    poll('poll'),
    result('poll', exitHeader(1))
  )
  const { result: r } = await analyzeDetail(data, { shell: false })
  assert.equal(r.activity.tools.at(-1).continuationTargetId, undefined)
  assert.deepEqual(r.processes[0].continuationCallIds, [])
  assert.equal(r.processes[0].exitCode, undefined)
})

test('late receipts from concurrent polls cannot reopen an exited process or conceal conflicting exits', async () => {
  for (const [late, expected, code] of [
    [processHeader(73), 'completed', 0],
    [exitHeader(0), 'completed', 0],
    [exitHeader(1), 'unknown', undefined]
  ]) {
    const data = file(
      context(),
      run('x', 'file.txt'),
      result('x', processHeader(73)),
      poll('first'),
      poll('next'),
      result('next', exitHeader(0)),
      result('first', late),
      poll('after')
    )
    const a = await analyze(data)
    const { result: r } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, 1)
    assert.deepEqual(r.processes[0].continuationCallIds, ['first', 'next'])
    assert.equal(r.processes[0].exitCode, code)
    assert.equal(r.processes[0].status, expected)
    assert.equal(r.activity.tools[0].status, expected)
    assert.equal(
      r.diagnostics.some((d) => d.code === 'TOOL_RESULT_CONFLICT'),
      expected === 'unknown'
    )
    assert.deepEqual(
      r.processes[0].sourceRefs.map((s) => s.line),
      [2, 3, 4, 5, 6, 7]
    )
    const { result: files } = await analyzeDetail(data)
    assert.equal(files.fileAudit.reads[0].occurrences[0].status, expected)
  }
})

test('a same-turn recorded process end permits reuse after a batch but still allows final collection', async () => {
  const start = item('response_item', {
    type: 'custom_tool_call',
    name: 'exec',
    call_id: 'batch',
    input: "text(await Promise.all([tools.exec_command({cmd:'a'}),tools.exec_command({cmd:'b'})]))"
  })
  const header = 'Script completed\nWall time 0.1 seconds\nOutput:\n'
  const shared = result(
    'batch',
    header +
      JSON.stringify(
        [73, 74].map((session_id) => ({ chunk_id: 't', session_id, wall_time_seconds: 1, output: '' }))
      )
  )
  const ended = (turn_id, fields) =>
    event('item_completed', {
      turn_id,
      item: {
        type: 'CommandExecution',
        source: 'unified_exec_startup',
        id: 'exec-independent',
        process_id: '73',
        status: 'completed',
        exit_code: 0,
        ...fields
      }
    })
  for (const [end, ok] of [
    [ended('a'), true],
    [ended('b'), false],
    [ended('a', { exit_code: 1 }), false],
    [ended('a', { source: 'user_shell' }), false],
    [ended('a', { status: 'in_progress' }), false],
    [ended('a', { process_id: '073' }), false]
  ]) {
    const data = file(
      context(),
      start,
      shared,
      end,
      run('new', 'new.txt'),
      result('new', processHeader(73)),
      poll('next'),
      result('next', exitHeader(3)),
      poll('sibling', 74)
    )
    const a = await analyze(data)
    const { result: r, coverage } = await analyzeDetail(data, { shell: false })
    assert.equal(a.unlinkedContinuations, ok ? 0 : 1)
    assert.equal(coverage.unlinkedContinuations, a.unlinkedContinuations)
    assert.equal(a.executions.length, 2)
    assert.equal(
      r.activity.tools.find((t) => t.callId === 'next').continuationTargetId,
      ok ? 'tool-new' : undefined
    )
    assert.equal(r.activity.tools.at(-1).continuationTargetId, 'tool-batch')
    assert.equal(r.processes.at(-1).exitCode, ok ? 3 : undefined)
    assert.deepEqual(
      r.processes[0].sourceRefs.map((s) => s.line),
      [2, 3]
    )
  }
  const data = file(
    context(),
    run('old', 'first.txt'),
    result('old', processHeader(73)),
    ended('a'),
    poll('final'),
    result('final', exitHeader(0))
  )
  const { result: r } = await analyzeDetail(data, { shell: false })
  assert.deepEqual(r.processes[0].continuationCallIds, ['final'])
  assert.deepEqual(
    r.processes[0].sourceRefs.map((s) => s.line),
    [2, 3, 5, 6]
  )
})
