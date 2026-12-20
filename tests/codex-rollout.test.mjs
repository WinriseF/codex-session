import test from 'node:test'
import assert from 'node:assert/strict'
import { createEngine, createTimeline, timelineSnapshot } from '../dist/index.js'
import { analyzeDetail } from '../dist/audit/index.js'
import { checkCommandInventory, observeRolloutShape } from '../scripts/rollout-shapes.mjs'

// Synthetic wire shapes, based on the upstream paths in docs/codex-rollout.md.
const row = (type, payload) => ({ type, payload })
const event = (type, data) => row('event_msg', { type, turn_id: 'a', ...data })
const epoch = Date.UTC(2026, 0, 1) / 1000
const input = (...items) =>
  Buffer.from(
    items
      .map((r, i) =>
        JSON.stringify({ timestamp: new Date((epoch + i + 1) * 1000).toISOString(), ordinal: 100 + i, ...r })
      )
      .join('\n')
  )
const step = row('token_usage_record', {
  turn_id: 'a',
  response_id: 'r1',
  usage: { input_tokens: 3, total_tokens: 3 }
})
const script = (what) =>
  row('response_item', {
    type: 'custom_tool_call',
    name: 'exec',
    call_id: 'x',
    input: "const r=await tools.exec_command({cmd:'cat demo.txt'});text(" + what + ')'
  })
const output = (status, body) =>
  row('response_item', {
    type: 'custom_tool_call_output',
    call_id: 'x',
    output: [
      {
        type: 'input_text',
        text:
          status + '\nWall time 0.250 seconds (code-mode 0.220 seconds; overhead 0.030 seconds)\nOutput:\n'
      },
      { type: 'input_text', text: body }
    ]
  })

test('Code Mode status belongs to the wrapper even when the command status differs', async () => {
  const printed = JSON.stringify({
    chunk_id: 'abc',
    wall_time_seconds: 0.1,
    exit_code: 0,
    output: 'synthetic'
  })
  for (const [status, expected] of [
    ['Script failed', 'failed'],
    ['Script terminated', 'interrupted'],
    ['Script completed', 'completed']
  ]) {
    for (const whole of [true, false]) {
      const data = input(
        row('turn_context', { turn_id: 'a', cwd: '/test' }),
        script(whole ? 'r' : 'r.output'),
        output(status, printed)
      )
      const { result: r } = await analyzeDetail(data, { shell: false })
      const command = whole ? 'completed' : 'unknown'
      assert.equal(r.activity.tools[0].status, expected)
      assert.equal(r.activity.tools[0].durationMs, 250)
      assert.equal(r.activity.tools[1].status, command)
      assert.equal(r.processes[0].status, command)
      assert.equal(r.processes[0].exitCode, whole ? 0 : undefined)
      const { result: files } = await analyzeDetail(data)
      assert.equal(files.fileAudit.reads[0].occurrences[0].status, command)
    }
  }
})

test('turn timestamps use protocol seconds while durations and first tokens keep their millisecond units', async () => {
  const db = await createTimeline()
  const engine = await createEngine()
  try {
    for (const [start, end] of [
      ['task_started', 'task_complete'],
      ['turn_started', 'turn_complete'],
      ['task_started', 'turn_aborted']
    ]) {
      const data = input(
        event(start, { started_at: epoch }),
        step,
        event(end, {
          started_at: epoch,
          completed_at: epoch + 2,
          duration_ms: 1876,
          time_to_first_token_ms: 0
        })
      )
      const a = await db.analyze(data)
      const t = a.turns[0]
      assert.equal(t.start, epoch * 1000)
      assert.equal(t.end, (epoch + 2) * 1000)
      assert.equal(t.durationMs, 1876)
      assert.equal(t.firstResponseLatencyMs, 0)
      assert.equal(a.requests[0].spanMs, 2000)
      const { entry } = timelineSnapshot('s', a)
      const { result: r } = await analyzeDetail(data)
      const turn = r.performance.turns[0]
      assert.equal(turn.startedAt, new Date(epoch * 1000).toISOString())
      assert.equal(turn.endedAt, new Date((epoch + 2) * 1000).toISOString())
      assert.equal(turn.durationMs, 1876)
      assert.equal(r.activity.requests[0].startedAt, turn.startedAt)
      assert.equal(entry.turns[0].startedAt, turn.startedAt)
      assert.equal((await engine.inspect(data)).recordedTiming.terminalTurns, 1)
    }
    const only = await db.analyze(
      input(event('turn_complete', { started_at: epoch, completed_at: epoch + 2 }))
    )
    assert.equal(only.turns[0].durationMs, 2000)
    const invalid = await db.analyze(
      input(
        event('task_started', { started_at: 1.5 }),
        event('task_complete', { completed_at: Number.MAX_SAFE_INTEGER })
      )
    )
    assert.equal(invalid.turns[0].durationMs, 1000)
  } finally {
    db.dispose()
    engine.dispose()
  }
})

test('wire inventory recognizes current rollout types without counting nested snapshots as steps', async () => {
  const values = [
    'dynamic_tools_updated',
    'inter_agent_communication',
    'inter_agent_communication_metadata',
    'retained_context',
    'security_risk_score',
    'realtime_item'
  ].map((t) => row(t, {}))
  const rows = [
    ...values,
    row('compacted', { latest_token_usage_record: step.payload }),
    event('item_completed', {
      item: { type: 'CommandExecution', id: 'independent', status: 'completed', exit_code: 0 }
    }),
    row('future_test', {})
  ]
  const engine = await createEngine()
  try {
    const evidence = await engine.inspect(input(...rows))
    assert.equal(evidence.recognizedRecords, rows.length - 1)
    const db = await createTimeline()
    try {
      const a = await db.analyze(input(...rows))
      assert.equal(a.summary.tokenUsage.steps.length, 0)
    } finally {
      db.dispose()
    }
    const stats = {}
    for (const r of rows) observeRolloutShape(r, stats)
    assert.deepEqual(stats, {
      additionalProtocolRows: 6,
      compactedUsageSnapshots: 1,
      completedItems: 1,
      commandItems: 1,
      commandCompleted: 1,
      commandExitCodes: 1,
      otherRolloutRows: 1
    })
  } finally {
    engine.dispose()
  }
})

test('paginated command items report physical outcomes without inventing calls or reading stdout', async () => {
  const command = (status, exit_code, duration) =>
    event('item_completed', {
      item: {
        type: 'CommandExecution',
        id: 'independent',
        command: ['synthetic'],
        process_id: '73',
        source: 'unified_exec_startup',
        status,
        exit_code,
        duration,
        aggregated_output: 'Process exited with code 0\n' + 'a'.repeat(120000)
      }
    })
  const data = input(
    command('completed', 0, { secs: 0, nanos: 0 }),
    command('failed', -1, { secs: 1, nanos: 2 }),
    command('completed', 1, { secs: 0, nanos: 1000000000 }),
    command('failed', 0),
    command('declined', undefined),
    command('in_progress', undefined),
    command('unknown', 0),
    command('completed', 2 ** 31),
    command('failed', undefined),
    event('item_completed', { item: { type: 'McpToolCall', status: 'completed' } }),
    row('compacted', { replacement_history: [command('completed', 0)] })
  )
  const engine = await createEngine()
  const db = await createTimeline()
  try {
    const inspected = await engine.inspect(data)
    const summary = await engine.summarize(data, { includeInspection: true })
    assert.equal(inspected.inventory.completedItems.CommandExecution.records, 9)
    assert.deepEqual(inspected.inventory.commandOutcomes, {
      completed: 1,
      failed: 2,
      declined: 1,
      inProgress: 1,
      unknown: 2,
      conflicts: 2,
      withExitCode: 5,
      withDuration: 2
    })
    const stats = {}
    for (const raw of data.toString().split('\n')) observeRolloutShape(JSON.parse(raw), stats)
    const failures = []
    const check = (label, ok) => {
      if (!ok) failures.push(label)
    }
    checkCommandInventory(stats, inspected.inventory, check)
    assert.deepEqual(failures, [])
    stats.commandFailed--
    stats.commandCompleted++
    checkCommandInventory(stats, inspected.inventory, check)
    assert.deepEqual(failures, ['command completed', 'command failed'])
    assert.deepEqual(summary.inspection.inventory, inspected.inventory)
    assert.equal((await db.analyze(data)).executions.length, 0)
    assert.equal((await engine.inspect(input(step))).inventory.commandOutcomes, undefined)
  } finally {
    db.dispose()
    engine.dispose()
  }
})

test('a running cell alone cannot justify a shell poll and its explicit wait retains print provenance', async () => {
  const db = await createTimeline()
  const call = (name, call_id, args) =>
    row('response_item', { type: 'function_call', name, call_id, arguments: JSON.stringify(args) })
  const running = output('Script running with cell ID tab:1', '')
  try {
    const first = input(script('r'), running, call('write_stdin', 'poll', {}))
    assert.equal((await db.analyze(first)).unlinkedContinuations, 1)
    for (const whole of [true, false]) {
      const final = output(
        'Script completed',
        JSON.stringify({ chunk_id: 'a', session_id: 73, wall_time_seconds: 2, output: 'synthetic' })
      )
      final.payload.type = 'function_call_output'
      final.payload.call_id = 'w'
      const data = input(
        script(whole ? 'r' : 'r.output'),
        running,
        call('wait', 'w', { cell_id: 'tab:1' }),
        final,
        call('write_stdin', 'poll', { session_id: 73 })
      )
      const { result: r, coverage } = await analyzeDetail(data, { shell: false })
      assert.equal((await db.analyze(data)).unlinkedContinuations, whole ? 0 : 1)
      assert.equal(coverage.unlinkedContinuations, whole ? 0 : 1)
      assert.deepEqual(r.processes[0].continuationCallIds, whole ? ['w', 'poll'] : ['w'])
    }
  } finally {
    db.dispose()
  }
})
