// Independent checks for the local rollout verifier. Retain counters and
// locations, never whole transcripts. Only fixed labels and counts escape.
import { posix } from 'node:path'
import { ExecutionEvidence } from './verify-execution.mjs'
import { observeRolloutShape } from './rollout-shapes.mjs'

const names = {
  input_tokens: 'input',
  cached_input_tokens: 'cachedInput',
  cache_write_input_tokens: 'cacheWriteInput',
  output_tokens: 'output',
  reasoning_output_tokens: 'reasoningOutput',
  total_tokens: 'total'
}
function counts(raw) {
  if (raw?.total_tokens == null) return
  const values = {}
  for (const [field, name] of Object.entries(names)) {
    const n = Object.hasOwn(raw, field) ? raw[field] : 0
    if (!Number.isSafeInteger(n) || n < 0) return
    values[name] = n
  }
  values.freshInput = Math.max(0, values.input - values.cachedInput)
  values.visibleOutput = Math.max(0, values.output - values.reasoningOutput)
  return values
}

const same = (actual, expected, fields = Object.keys(expected)) =>
  fields.every((k) => actual?.[k] === expected[k])

// Split on the original bytes so non-ASCII characters and CRLF do not
// change source ranges. Only a BOM at offset zero is outside the first row.
async function* lines(stream) {
  let parts = [],
    offset = 0,
    line = 0
  function take(bytes, lf) {
    const begin = offset === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
    const end = bytes.length - Number(lf && bytes.at(-1) === 13)
    const byteStart = offset + begin,
      byteEnd = offset + end
    offset += bytes.length + Number(lf)
    return { line: ++line, byteStart, byteEnd, lineEnd: offset, body: bytes.subarray(begin, end) }
  }
  for await (const chunk of stream) {
    let start = 0
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, i)
      yield take(parts.length ? Buffer.concat([...parts, piece]) : piece, true)
      parts = []
      start = i + 1
    }
    if (start < chunk.length) parts.push(chunk.subarray(start))
  }
  if (parts.length) yield take(Buffer.concat(parts), false)
}

export async function verifyRows(
  stream,
  index,
  summary,
  { result, inferredModels },
  pricing,
  analysis,
  runs
) {
  const execution = new ExecutionEvidence()
  const stats = {
    lines: 0,
    records: 0,
    decodedBytes: 0,
    directCalls: 0,
    references: 0,
    uniqueResponses: 0,
    duplicateResponses: 0,
    responseConflicts: 0,
    unpairedResponses: 0,
    legacyOnlySteps: 0,
    inferred: 0,
    inferredTokens: 0,
    invalid: 0,
    mismatches: 0
  }
  const errors = {}
  function check(label, valid) {
    if (!valid) {
      errors[label] = (errors[label] ?? 0) + 1
      stats.mismatches++
    }
  }

  const ids = new Map(),
    responses = [],
    mirrors = [],
    contexts = new Map(),
    compact = new Set()
  const turns = new Map()
  const calls = new Map()
  const locations = new Map()
  const patches = new Map()
  for (const file of result.fileAudit.changes) {
    for (const patch of file.patches) {
      const line = patch.sourceRef?.line
      if (!patches.has(line)) patches.set(line, [])
      patches.get(line).push({ file, patch })
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let currentTurn,
    cumulative,
    thread,
    decreased = false,
    sessionModel,
    activeModel,
    inherited = false,
    complete = true
  function observeModel(turn, model, context) {
    if (!turn || !model) return
    const prior = contexts.get(turn)
    contexts.set(turn, {
      model: !prior || prior.model === model ? model : null,
      context: context || !!prior?.context
    })
  }
  for await (const { body, ...at } of lines(stream)) {
    stats.lines = at.line
    stats.decodedBytes = at.lineEnd
    if (!body.length) continue
    const sequence = ++stats.records
    const record = index[sequence - 1]
    check('index range', record?.sequence === sequence && same(record, at))
    locations.set(at.line, { ...at, sequence })
    let row
    try {
      row = JSON.parse(decoder.decode(body))
    } catch {
      stats.invalid++
      continue
    }
    observeRolloutShape(row, stats)
    verifyPatch(row, patches.get(at.line) ?? [], stats, check)
    patches.delete(at.line)
    execution.observe(row, at.line, currentTurn)
    const { type, payload: p } = row ?? {}
    check('record type', typeof type === 'string' && record?.type === type)
    if (
      type === 'event_msg' &&
      typeof p?.turn_id === 'string' &&
      p.turn_id &&
      ['task_started', 'turn_started', 'task_complete', 'turn_complete', 'turn_aborted'].includes(p.type)
    ) {
      const t = turns.get(p.turn_id) ?? {}
      const valid = (n) => Number.isSafeInteger(n) && Math.abs(n) <= 8_640_000_000_000
      if (valid(p.started_at)) t.start ??= p.started_at * 1000
      if (!['task_started', 'turn_started'].includes(p.type)) {
        t.end = valid(p.completed_at) ? p.completed_at * 1000 : undefined
        if (Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0) t.duration = p.duration_ms
        if (Number.isSafeInteger(p.time_to_first_token_ms) && p.time_to_first_token_ms >= 0)
          t.first = p.time_to_first_token_ms
      }
      turns.set(p.turn_id, t)
    }
    if (type === 'compacted') compact.add(at.line)
    if (type === 'session_meta') {
      if (typeof p?.model === 'string') activeModel = sessionModel = p.model
      const thread = p?.thread_source
      inherited ||=
        [p?.forked_from_id, p?.parent_session_id, thread?.parent_thread_id, thread?.parent_session_id].some(
          (v) => typeof v === 'string'
        ) ||
        [p?.source, thread, p?.originator].some((value) => /sub_?agent|fork/i.test(JSON.stringify(value)))
    }
    if (
      type === 'turn_context' ||
      (type === 'event_msg' && ['task_started', 'turn_started'].includes(p?.type))
    ) {
      if (typeof p?.turn_id === 'string' && p.turn_id !== currentTurn) {
        currentTurn = p.turn_id
        activeModel = sessionModel
      }
      if (type === 'turn_context') {
        if (typeof p?.model === 'string') activeModel = p.model
        observeModel(p?.turn_id, p?.model, true)
      }
    }
    if (
      type === 'response_item' &&
      [
        'function_call',
        'custom_tool_call',
        'local_shell_call',
        'tool_search_call',
        'web_search_call'
      ].includes(p?.type)
    ) {
      const name =
        p.type === 'tool_search_call'
          ? 'tool_search'
          : p.type === 'web_search_call'
            ? 'web_search'
            : typeof p.name === 'string'
              ? p.name
              : p.type
      calls.set(at.line, { name, id: p.type === 'web_search_call' ? undefined : (p.call_id ?? p.id) })
      stats.directCalls++
    }
    if (type === 'event_msg' && p?.type === 'token_count') {
      const next = counts(p.info?.total_token_usage)
      if (!next) {
        if (p.info && typeof p.info === 'object' && !Array.isArray(p.info)) complete = false
        continue
      }
      if (cumulative && cumulative.value.total > next.total) decreased = true
      const sample = counts(p.info?.last_token_usage)
      if (cumulative?.value.total !== next.total) {
        if (!sample) complete = false
        else mirrors.push({ at, turn: currentTurn, sample, model: activeModel, timestamp: row.timestamp })
      }
      cumulative = { value: next, line: at.line }
    }
    if (type !== 'token_usage_record') continue
    const sample = counts(p?.usage)
    if (!sample) {
      stats.invalid++
      continue
    }
    if (typeof p.response_id === 'string' && p.response_id) {
      const prior = ids.get(p.response_id)
      if (prior) {
        stats.duplicateResponses++
        const differs = (old, value) => typeof old === 'string' && typeof value === 'string' && old !== value
        if (!same(sample, prior.sample) || differs(prior.model, p.model) || differs(prior.turn, p.turn_id)) {
          stats.responseConflicts++
          complete = false
        }
        continue
      }
      ids.set(p.response_id, { sample, model: p.model, turn: p.turn_id ?? currentTurn })
    }
    stats.uniqueResponses++
    responses.push({
      at,
      turn: p.turn_id ?? currentTurn,
      explicit: p.turn_id,
      currentTurn,
      sample,
      model: typeof p.model === 'string' ? p.model : undefined,
      timestamp: row.timestamp
    })
    observeModel(p.turn_id ?? currentTurn, p.model, false)
    thread = { line: at.line, value: counts(p.thread_token_usage) }
  }
  check('line count', summary.lineCount === stats.lines && result.source.lineCount === stats.lines)
  check(
    'record count',
    [summary.recordCount, result.source.recordCount, index.length].every((n) => n === stats.records)
  )
  check('decoded size', summary.bytesRead === stats.decodedBytes)
  check('patch source', patches.size === 0)

  function reference(ref, full = false) {
    const original = locations.get(ref?.line)
    stats.references++
    check(
      'source range',
      original &&
        same(ref, original, full ? ['sequence', 'byteStart', 'byteEnd', 'lineEnd'] : ['byteStart', 'byteEnd'])
    )
  }
  const byId = new Map(result.performance.turns.map((t) => [t.id, t]))
  for (const [id, t] of turns) {
    const actual = byId.get(id)
    if (t.start !== undefined) check('turn start seconds', Date.parse(actual?.startedAt) === t.start)
    if (t.end !== undefined) check('turn end seconds', Date.parse(actual?.endedAt) === t.end)
    if (t.duration !== undefined) check('turn duration ms', actual?.durationMs === t.duration)
    if (t.first !== undefined) check('first token ms', actual?.firstResponseLatencyMs === t.first)
  }
  verifyTools(result, calls, reference, check)
  for (const run of runs) for (const ref of run.sourceRefs) reference(ref)
  for (const batch of analysis.executions) for (const ref of batch.sourceRefs) reference(ref, true)
  execution.verify(result, analysis, runs, stats, check)
  verifyLedger(
    {
      responses,
      mirrors,
      contexts,
      compact,
      thread,
      cumulative,
      decreased,
      complete: complete && !stats.invalid,
      inherited,
      pricing
    },
    summary.tokenUsage,
    result,
    inferredModels,
    stats,
    reference,
    check
  )
  return { stats, errors }
}

// Compare the original change map with the projected patches on that physical
// line. Paths are labels only. Do not resolve them against the host filesystem.
function verifyPatch(row, actual, stats, check) {
  const p = row?.type === 'event_msg' && row.payload
  const modern = p?.type === 'item_completed' && p.item?.type === 'FileChange'
  const legacy = p?.type === 'patch_apply_end'
  if (!modern && !legacy) {
    if (actual.length) check('unexpected patch source', false)
    return
  }
  const event = modern ? p.item : p
  const success = modern ? event.status === 'completed' : event.success === true
  if (
    !success ||
    event.success === false ||
    event.is_error ||
    event.exit_code ||
    ['failed', 'declined'].includes(event.status)
  ) {
    check('unsuccessful patch', actual.length === 0)
    return
  }
  const entries = Object.entries(event.changes ?? {}).filter(
    ([path, item]) => path && ['add', 'delete', 'update'].includes(item?.type)
  )
  stats.patchEvents = (stats.patchEvents ?? 0) + 1
  stats.fileChanges = (stats.fileChanges ?? 0) + entries.length
  check('patch count', actual.length === entries.length)
  const matches = (path, raw) => {
    const target = posix.normalize(raw.replaceAll('\\', '/'))
    return path === target || (!posix.isAbsolute(target) && path?.endsWith('/' + target))
  }
  for (const [name, item] of entries) {
    const move = item.move_path ?? item.movePath
    const op = move ? 'move' : { add: 'create', delete: 'delete', update: 'modify' }[item.type]
    const i = actual.findIndex(
      ({ file, patch }) =>
        file.originalPaths.includes(name) &&
        patch.callId === (modern ? event.id : event.call_id) &&
        patch.operation === op &&
        matches(patch.path, move || name) &&
        (!move || matches(patch.oldPath, name))
    )
    check('patch evidence', i >= 0)
    if (i >= 0) actual.splice(i, 1)
  }
}

function verifyTools(result, calls, reference, check) {
  for (const tool of result.activity.tools) {
    for (const ref of tool.sourceRefs) reference(ref)
    if (tool.origin !== 'direct') continue
    const line = tool.sourceRefs[0]?.line
    const call = calls.get(line)
    check(
      'direct tool',
      call && tool.name === call.name && (typeof call.id !== 'string' || call.id === tool.callId)
    )
    calls.delete(line)
  }
  check('missing direct tools', calls.size === 0)
  for (const event of result.trajectory) for (const ref of event.refs) reference(ref)
  for (const run of result.processes) for (const ref of run.sourceRefs) reference(ref)
  for (const row of result.diagnostics) if (row.sourceRef) reference(row.sourceRef)
  for (const read of result.fileAudit.reads)
    for (const item of read.occurrences) if (item.sourceRef) reference(item.sourceRef)
  for (const change of result.fileAudit.changes)
    for (const item of change.patches) if (item.sourceRef) reference(item.sourceRef)
}

function verifyLedger(evidence, usage, result, inferredModels, stats, reference, check) {
  const { responses, mirrors, contexts, compact, thread, cumulative, decreased } = evidence
  // Pair equal mirrors in source order, without using the SDK's step list.
  const signature = (row) => JSON.stringify([row.turn, row.sample])
  const queues = new Map()
  for (const row of responses) {
    const key = signature(row)
    if (!queues.has(key)) queues.set(key, [])
    queues.get(key).push(row)
  }
  const expected = mirrors.map((row) => ({ row, response: queues.get(signature(row))?.shift() }))
  for (const list of queues.values()) for (const row of list) expected.push({ row, response: row })
  expected.sort((a, b) => a.row.at.line - b.row.at.line)
  const sum = counts({ total_tokens: 0 })
  const { samples } = result.tokenUsage
  check(
    'step count',
    [usage.steps.length, samples.length, result.activity.requests.length].every((n) => n === expected.length)
  )
  for (const [i, { row, response }] of expected.entries()) {
    const step = usage.steps[i],
      sample = samples[i],
      request = result.activity.requests[i]
    for (const key in sum) sum[key] += row.sample[key]
    if (!response) stats.legacyOnlySteps++
    if (response && response.at.line !== step?.responseRef?.line) stats.unpairedResponses++
    check(
      'mirror pairing',
      step?.sourceRef.line === row.at.line && step?.responseRef?.line === response?.at.line
    )
    if (!step || !sample || !request) continue
    reference(step.sourceRef, true)
    if (step.responseRef) reference(step.responseRef, true)
    reference(sample.sourceRef)
    reference(request.sourceRef)
    check('step counts', same(step.usage, row.sample) && same(sample, row.sample, Object.values(names)))
    check(
      'request counts',
      request.totalTokens === row.sample.total && request.visibleOutputTokens === row.sample.visibleOutput
    )
    check(
      'step references',
      [sample, request].every(
        (r) => r.sourceRef.line === row.at.line && r.sequence === step.sourceRef.sequence
      )
    )
    check('turn', (step.turnId ?? undefined) === row.turn && sample.turnId === row.turn)
    check('step time', (step.timestamp ?? undefined) === (row.timestamp ?? undefined))
    check(
      'model',
      (step.model ?? undefined) === sample.model && sample.model === (response?.model ?? row.model)
    )
    const hint = inferredModels.get(step.sourceRef.sequence)
    const evidence = contexts.get(row.explicit)
    const candidate =
      response === row &&
      !row.model &&
      row.explicit &&
      compact.has(row.at.line + 1) &&
      evidence?.context &&
      evidence.model
    // Late responses can belong to a different active turn. Require a hint
    // only for unambiguous adjacency within the current context.
    if (candidate && row.explicit === row.currentTurn) check('missing model hint', hint === candidate)
    if (hint !== undefined) {
      check('model inference', !step.model && candidate === hint)
      stats.inferred++
      stats.inferredTokens += row.sample.total
    }
  }
  check('unmatched hints', inferredModels.size === stats.inferred)
  check('step sums', same(usage.stepTotals, sum))
  if (usage.totalRef) reference(usage.totalRef, true)
  // A decreased legacy counter cannot be the final authority. A response
  // total may supersede it only if it covers all known observations.
  let recorded = decreased ? undefined : cumulative
  if (
    thread?.value &&
    !stats.legacyOnlySteps &&
    thread.value.total >= Math.max(sum.total, recorded?.value.total ?? 0)
  )
    recorded = thread
  if (responses.length && recorded && recorded.value.total < sum.total) recorded = undefined
  const total = recorded?.value ?? (expected.length ? sum : undefined)
  const source = recorded ? 'cumulative' : total ? 'samples' : null
  // Reconcile within a file first. A surplus in another file cannot
  // cancel an observed shortfall or make those steps billable.
  const difference = (total?.total ?? 0) - sum.total
  const conflict =
    difference < 0 ||
    (difference === 0 && !!total && !same(total, sum, ['input', 'cachedInput', 'cacheWriteInput', 'output']))
  const unallocated = Math.max(0, difference)
  Object.assign(stats, {
    steps: expected.length,
    stepTokens: sum.total,
    cumulativeTokens: recorded?.value.total ?? 0,
    summaryTokens: total?.total ?? 0,
    missingTotals: Number(!total),
    shortfallTokens: Math.max(0, -difference),
    unallocatedTokens: unallocated,
    pricingConflicts: Number(conflict),
    tokens: sum.total + unallocated
  })
  for (const u of [usage, result.tokenUsage]) {
    check('pricing conflict', u.pricingConflict === (conflict || undefined))
    check('usage completeness', u.complete === evidence.complete)
    check('usage scope', u.scope === (evidence.inherited ? 'possibly-inherited' : 'session'))
    check('usage status', u.status === (total ? 'available' : decreased ? 'invalid' : 'missing'))
  }
  verifyPricing(expected, total, conflict, evidence, stats, check)
  check(
    'cumulative reference',
    usage.totalRef?.line === recorded?.line &&
      usage.totalSource === source &&
      (result.tokenUsage.totalSource ?? null) === source
  )
  check(
    'usage source',
    total
      ? same(usage.total, total) && same(result.tokenUsage.total, total, Object.values(names))
      : usage.total == null && result.tokenUsage.total == null
  )
  check('unallocated', total ? usage.unallocatedTokens === unallocated : usage.unallocatedTokens == null)
}

// Independently weight raw counters. One invalid split invalidates that
// model's groups. A complete estimate also needs every step and no remainder.
function verifyPricing(rows, total, conflict, { complete, inherited, pricing }, stats, check) {
  check(
    'card totals',
    pricing.recorded === total?.total && pricing.tokens === (total ? stats.tokens : undefined)
  )
  check('bucket totals', pricing.steps === rows.length && pricing.stepTokens === stats.stepTokens)
  let priced = 0,
    cost = 0
  if (total && complete && !conflict && !inherited) {
    const groups = new Map()
    for (const { row, response } of rows) {
      const model = response?.model ?? row.model
      if (!model) continue
      const { input, cachedInput, cacheWriteInput, output, total } = row.sample
      const fresh = input - cachedInput - cacheWriteInput
      if (fresh < 0 || input + output !== total) {
        groups.set(model, null)
        continue
      }
      if (groups.get(model) === null) continue
      const group = groups.get(model) ?? { steps: 0, cost: 0 }
      group.steps++
      group.cost += (2 * fresh + cachedInput + 3 * cacheWriteInput + 4 * output) * (input >= 1024 ? 2 : 1)
      groups.set(model, group)
    }
    for (const group of groups.values())
      if (group) {
        priced += group.steps
        cost += group.cost
      }
  }
  const full = priced > 0 && priced === rows.length && stats.unallocatedTokens === 0
  stats.pricedSteps = priced
  stats.fullyPricedFiles = Number(full)
  check('priced coverage', pricing.coverage.priced === priced)
  check('bucket cost', pricing.coverage.cost === cost)
  check('estimate coverage', pricing.priced === (full ? priced : undefined))
  check('estimate cost', pricing.total === (full ? cost : undefined))
}
