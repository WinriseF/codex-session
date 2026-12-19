// Independent checks for the local rollout verifier. Retain counters and
// locations, never whole transcripts. Only fixed labels and counts escape.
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

export async function verifyRows(stream, index, summary, { result, inferredModels }) {
  const stats = {
    lines: 0,
    records: 0,
    decodedBytes: 0,
    directCalls: 0,
    references: 0,
    uniqueResponses: 0,
    duplicateResponses: 0,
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

  const ids = new Set(),
    responses = [],
    mirrors = [],
    contexts = new Map(),
    compact = new Set()
  const calls = new Map()
  const locations = new Map()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let currentTurn,
    cumulative,
    thread,
    decreased = false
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
    const { type, payload: p } = row ?? {}
    check('record type', typeof type === 'string' && record?.type === type)
    if (type === 'compacted') compact.add(at.line)
    if (type === 'turn_context' || (type === 'event_msg' && p?.type === 'task_started')) {
      if (typeof p?.turn_id === 'string') currentTurn = p.turn_id
      if (type === 'turn_context') observeModel(p?.turn_id, p?.model, true)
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
      if (!next) continue
      if (cumulative && cumulative.value.total > next.total) decreased = true
      const sample = counts(p.info?.last_token_usage)
      if (sample && cumulative?.value.total !== next.total)
        mirrors.push({ at, turn: currentTurn, sample, timestamp: row.timestamp })
      cumulative = { value: next, line: at.line }
    }
    if (type !== 'token_usage_record') continue
    const sample = counts(p?.usage)
    if (!sample) {
      stats.invalid++
      continue
    }
    if (typeof p.response_id === 'string' && p.response_id) {
      if (ids.has(p.response_id)) {
        stats.duplicateResponses++
        continue
      }
      ids.add(p.response_id)
    }
    stats.uniqueResponses++
    responses.push({
      at,
      turn: p.turn_id ?? currentTurn,
      explicit: p.turn_id,
      currentTurn,
      sample,
      model: p.model,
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

  function reference(ref, full = false) {
    const original = locations.get(ref?.line)
    stats.references++
    check(
      'source range',
      original &&
        same(ref, original, full ? ['sequence', 'byteStart', 'byteEnd', 'lineEnd'] : ['byteStart', 'byteEnd'])
    )
  }
  verifyTools(result, calls, reference, check)
  verifyLedger(
    { responses, mirrors, contexts, compact, thread, cumulative, decreased },
    summary.tokenUsage,
    result,
    inferredModels,
    stats,
    reference,
    check
  )
  return { stats, errors }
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
      (step.model ?? undefined) === sample.model && (!response?.model || step.model === response.model)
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
  check(
    'unallocated',
    total ? usage.unallocatedTokens === Math.max(0, total.total - sum.total) : usage.unallocatedTokens == null
  )
}
