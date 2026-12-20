import test from 'node:test'
import assert from 'node:assert/strict'
import { measurePricing } from '../scripts/measure-pricing.mjs'
import { createEngine, createTimeline, inspectTrace, timelineSnapshot } from '../dist/index.js'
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
    const detail = await analyzeDetail(input)
    const runs = (await analyzeDetail(input, { shell: false })).result.processes
    const pricing = measurePricing(timelineSnapshot('check', analysis), detail)
    const trace = await inspectTrace(input)
    mutate(index, summary, detail, pricing, analysis, runs, trace)
    // Force a split inside the BOM, a Unicode character, CRLF and JSON keys.
    const chunks = Array.from(input, (b) => Buffer.of(b))
    return await verifyRows(chunks, index, summary, detail, pricing, analysis, runs, trace)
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

const tool = (call_id, name, args) => ({
  type: 'response_item',
  payload: { type: 'function_call', call_id, name, arguments: JSON.stringify(args) }
})
const command = (id, path) => tool(id, 'exec_command', { cmd: 'cat ' + path })
const poll = (id, n) => tool(id, 'write_stdin', { session_id: n, chars: '' })
const receipt = (call_id, output) => ({
  type: 'response_item',
  payload: { type: 'function_call_output', call_id, output }
})
const end = (code) =>
  'Chunk ID: z\nWall time: 0.2500 seconds\nProcess exited with code ' +
  code +
  '\nOriginal token count: 3\nOutput:\nProcess exited with code 7'
const started = (n) =>
  'Chunk ID: k\nWall time: 0.0100 seconds\nProcess running with session ID ' + n + '\nOutput:\n'
const executionLog = raw(
  context,
  command('a', 'alpha.txt'),
  receipt('a', started(12)),
  command('b', 'beta.txt'),
  receipt('b', started(13)),
  poll('p', 13),
  receipt('p', end(0)),
  poll('q', 12),
  receipt('q', end(3))
)

test('independent execution checks bind outcomes to the correct polls and reads', async () => {
  const { stats, errors } = await verify(executionLog)
  assert.deepEqual(errors, {})
  assert.partialDeepStrictEqual(stats, {
    executionCalls: 4,
    executionChecked: 4,
    checkedExits: 2,
    checkedTargets: 2,
    checkedReads: 2
  })
  const changed = await verify(executionLog, (_, __, { result: r }, ___, analysis, runs) => {
    const [a, b, p, q] = r.activity.tools
    ;[p.continuationTargetId, q.continuationTargetId] = [q.continuationTargetId, p.continuationTargetId]
    ;[a.sourceRefs[1], b.sourceRefs[1]] = [b.sourceRefs[1], a.sourceRefs[1]]
    ;[runs[0].exitCode, runs[1].exitCode] = [runs[1].exitCode, runs[0].exitCode]
    ;[runs[0].sourceRefs[2], runs[1].sourceRefs[2]] = [runs[1].sourceRefs[2], runs[0].sourceRefs[2]]
    ;[analysis.executions[0].sourceRefs[1], analysis.executions[1].sourceRefs[1]] = [
      analysis.executions[1].sourceRefs[1],
      analysis.executions[0].sourceRefs[1]
    ]
    const [first, second] = r.fileAudit.reads.map((f) => f.occurrences[0])
    ;[first.status, second.status] = [second.status, first.status]
  })
  const remapped = await verify(executionLog, (_, __, { result: r }, ___, analysis, runs) => {
    const [first, second] = r.fileAudit.reads.map((f) => f.occurrences[0])
    ;[first.sourceRef, second.sourceRef] = [second.sourceRef, first.sourceRef]
    ;[runs[0].sourceRefs, runs[1].sourceRefs] = [runs[1].sourceRefs, runs[0].sourceRefs]
  })
  assert.equal(remapped.errors['source range'], undefined)
  assert.equal(remapped.errors['read source'], 2)
  assert.equal(remapped.errors['process identity'], 2)
  assert.equal(changed.errors['source range'], undefined)
  for (const label of [
    'execution result',
    'execution batch',
    'continuation target',
    'process continuation',
    'process exit',
    'read outcome'
  ])
    assert.ok(changed.errors[label], label)
})

test('execution coverage separates missing, conflicting, unsupported and truncated evidence', async () => {
  const { stats, errors } = await verify(
    raw(
      context,
      receipt('a', end(0)),
      command('a', 'early.txt'),
      command('b', 'missing.txt'),
      command('c', 'conflict.txt'),
      receipt('c', end(0)),
      receipt('c', end(1)),
      command('d', 'unknown.txt'),
      receipt('d', 'stdout only'),
      command('e', 'truncated.txt'),
      receipt('e', { _truncated: true }),
      tool('f', 'read_file', { path: 'direct.txt' }),
      receipt('f', { success: false })
    )
  )
  assert.deepEqual(errors, {})
  assert.partialDeepStrictEqual(stats, {
    executionCalls: 6,
    executionChecked: 2,
    executionMissing: 1,
    executionConflicts: 1,
    executionUnsupported: 1,
    executionTruncated: 1,
    checkedExits: 1,
    checkedReads: 2
  })
})

test('the verifier follows an explicit Code Mode wait and ignores stdout shaped like a return', async () => {
  const exec = (call_id, input) => ({
    type: 'response_item',
    payload: { type: 'custom_tool_call', call_id, name: 'exec', input }
  })
  const complete = (fields) => [
    { text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
    { text: JSON.stringify({ chunk_id: 'a', output: '', wall_time_seconds: 0.25, ...fields }) }
  ]
  const log = raw(
    context,
    exec('a', "text(await tools.exec_command({cmd:'cat demo.txt'}))"),
    receipt('a', [{ text: 'Script running with cell ID tab:1\nWall time 1.0 seconds\nOutput:\n' }]),
    tool('b', 'wait', { cell_id: 'tab:1' }),
    receipt('b', complete({ session_id: 74 })),
    exec('c', "const r=await tools.write_stdin({session_id:74,chars:''});text(r)"),
    receipt('c', complete({ exit_code: 1 })),
    exec('d', "const r=await tools.exec_command({cmd:'cat ignored'});text(r.output)"),
    receipt('d', complete({ exit_code: 0 }))
  )
  const { stats, errors } = await verify(log)
  assert.deepEqual(errors, {})
  assert.partialDeepStrictEqual(stats, {
    executionCalls: 4,
    executionChecked: 3,
    executionUnsupported: 1,
    checkedTargets: 2,
    checkedExits: 1,
    checkedReads: 1
  })
})

test('only unique same-turn command records corroborate a collected process exit', async () => {
  const recorded = (turn_id, exit_code) => ({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id,
      item: {
        type: 'CommandExecution',
        id: 'exec-independent',
        source: 'unified_exec_startup',
        process_id: '73',
        exit_code,
        status: exit_code === 0 ? 'completed' : 'failed'
      }
    }
  })
  for (const [items, agrees, conflict, reused] of [
    [[recorded('a', 2)], 1, 0, 0],
    [[recorded('b', 2)], 0, 0, 0],
    [[recorded('a', 1)], 0, 1, 0],
    [[recorded('a', 1), recorded('a', 2)], 0, 0, 1]
  ]) {
    const log = raw(
      context,
      command('launch', 'single.txt'),
      receipt('launch', started(73)),
      ...items,
      poll('finish', 73),
      receipt('finish', end(2))
    )
    const { stats, errors } = await verify(log)
    assert.deepEqual(errors, {})
    assert.partialDeepStrictEqual(stats, {
      commandExitAgreements: agrees,
      commandExitConflicts: conflict,
      reusedProcessIds: reused,
      checkedExits: 1,
      checkedTargets: 1
    })
  }
})

test('read verification distinguishes repeated files, pipelines and valid but swapped references', async () => {
  const cmd = "nl -ba src/demo.rs | sed -n '2,8p'; sed -n '3,6p' src/other.rs\nhead -n 2 src/demo.rs"
  const log = raw(context, tool('x', 'exec_command', { cmd }), receipt('x', end(0)))
  const verified = await verify(log)
  assert.deepEqual(verified.errors, {})
  assert.equal(verified.stats.checkedReads, 3)
  const altered = await verify(log, (_, __, { result: r }) => {
    const [a, b] = r.fileAudit.reads
    b.occurrences.push(a.occurrences.pop())
  })
  assert.equal(altered.errors['read source'], 1)
  assert.equal(altered.errors['read count'], undefined)
})

test('independent read checks reject output paths in place of input operands', async () => {
  const cmd = 'cat -n src/a.rs > out.txt; head -n 1 src/b.rs 2>err.txt'
  const log = raw(context, tool('x', 'exec_command', { cmd }), receipt('x', end(0)))
  const verified = await verify(log)
  assert.deepEqual(verified.errors, {})
  assert.equal(verified.stats.checkedReads, 2)
  const changed = await verify(log, (_, __, { result: r }) => {
    r.fileAudit.reads[0].path = 'out.txt'
  })
  assert.equal(changed.errors['read source'], 1)
  assert.equal(changed.errors['read count'], undefined)
})

test('independent verification detects missing FileChange rows and wrong paths or operations', async () => {
  const input = raw({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'FileChange',
        status: 'completed',
        id: 'edit',
        changes: { '/repo/a.ts': { type: 'add', content: 'x' } }
      }
    }
  })
  const { stats, errors } = await verify(input)
  assert.deepEqual(errors, {})
  assert.equal(stats.fileChanges, 1)
  for (const mutate of [
    (files) => files.pop(),
    (files) => {
      files[0].patches[0].path = '/repo/other.ts'
    },
    (files) => {
      files[0].patches[0].operation = 'delete'
    }
  ]) {
    const bad = await verify(input, (_, __, { result }) => mutate(result.fileAudit.changes))
    assert.ok(bad.errors['patch evidence'])
  }
})

test('verification detects missing async replies, incorrect MCP outcomes and trace-only patch loss', async () => {
  const done = (item) => ({ type: 'event_msg', payload: { turn_id: 'a', type: 'item_completed', item } })
  const input = raw(
    { type: 'turn_context', payload: { turn_id: 'a' } },
    {
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'm', name: 'fetch', namespace: 'mcp__test', arguments: '{}' }
    },
    done({
      id: 'm',
      type: 'McpToolCall',
      server: 'test',
      tool: 'fetch',
      status: 'completed',
      result: { isError: false }
    }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'm', output: 'opaque' } },
    done({
      type: 'AgentMessage',
      id: 'notify',
      delivery: 'async',
      content: [{ type: 'Text', text: 'distinct' }]
    }),
    done({
      type: 'FileChange',
      id: 'write',
      status: 'completed',
      changes: { 'path.txt': { type: 'add', content: 'a\nb' } }
    })
  )
  const ok = await verify(input)
  assert.deepEqual(ok.errors, {})
  assert.partialDeepStrictEqual(ok.stats, { mcpChecked: 1, asyncMessages: 1, patchEvents: 1, fileChanges: 1 })
  const bad = await verify(input, (_i, _s, { result }, _p, _a, _r, trace) => {
    result.activity.tools[0].status = 'failed'
    result.trajectory = result.trajectory.filter((e) => e.kind !== 'assistant')
    result.fileAudit.changes[0].patches[0].additions = 0
    trace.files = []
    trace.messages[0].source.line = 1
  })
  for (const label of [
    'async message',
    'async trace message',
    'MCP outcome',
    'patch content count',
    'patch trace evidence'
  ]) {
    assert.ok(bad.errors[label], label)
  }
})
