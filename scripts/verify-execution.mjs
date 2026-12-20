// Opt-in cross-check for the unambiguous subset of Codex tool records.
// No SDK imports. Only inspect syntax, never evaluate scripts or open paths.
import { parse } from 'acorn'

function literal(node) {
  if (node?.type === 'Literal') return node.value
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

// Accept only one direct, awaited call printed as a whole. More complex
// scripts still contribute to the coverage counters, never to ground truth.
function script(source) {
  if (typeof source !== 'string') return
  if (source.length > 65536) return { skip: 'Truncated' }
  let body
  try {
    body = parse(source, { ecmaVersion: 2024, allowAwaitOutsideFunction: true }).body
  } catch {
    return
  }
  const print = body.at(-1)?.expression
  if (print?.type !== 'CallExpression' || print.callee.name !== 'text' || print.arguments.length !== 1) return
  let [value] = print.arguments
  if (body.length === 2 && body[0].type === 'VariableDeclaration' && body[0].declarations.length === 1) {
    const { id, init } = body[0].declarations[0]
    if (
      id.type !== 'Identifier' ||
      value.type !== 'Identifier' ||
      id.name !== value.name ||
      ['tools', 'text'].includes(id.name)
    )
      return
    value = init
  } else if (body.length !== 1) return
  if (value?.type !== 'AwaitExpression') return
  const { callee, arguments: args } = value.argument
  if (
    value.argument.type !== 'CallExpression' ||
    callee?.object?.name !== 'tools' ||
    callee.computed ||
    args.length !== 1 ||
    args[0].type !== 'ObjectExpression'
  )
    return
  const fields = Object.create(null)
  for (const p of args[0].properties) {
    if (p.type !== 'Property' || p.computed || p.kind !== 'init' || p.method || p.shorthand) return
    const k = p.key.name ?? literal(p.key)
    if (typeof k !== 'string' || k === '__proto__' || Object.hasOwn(fields, k)) return
    fields[k] = literal(p.value)
    if (fields[k] === undefined) return
  }
  return { name: callee.property.name, fields }
}

// Only accept simple reads with at most one literal output redirect at
// the end. Skip substitutions, conditional execution and directory changes.
function readPaths(name, fields) {
  const path = (value) =>
    typeof value === 'string' &&
    value.length <= 1024 &&
    /^[\w./-]+$/.test(value) &&
    !value.includes('..') &&
    !value.includes('//') &&
    (value.includes('/') ||
      /\.[\w-]{1,16}$/.test(value) ||
      /^(?:README|Makefile|Dockerfile|LICENSE)$/i.test(value))
      ? value.replace(/^\.\//, '')
      : undefined
  if (name === 'read_file') {
    const file = path(fields.path ?? fields.file_path)
    return file ? [file] : []
  }
  const cmd = fields.cmd ?? fields.command
  if (typeof cmd !== 'string' || cmd.length > 4096) return []
  const paths = []
  for (const segment of cmd.split(/[;\n]/)) {
    if (!segment.trim()) continue
    const input = segment.trim().replace(/(?: +[12]|&)?>>? *[./\w][\w./-]*$/, '')
    const match =
      /^(?:cat(?: -n)?|nl(?: -ba)?|(?:head|tail)(?: -(?:n )?\d+)?|sed -n '\d+(?:,\d+)?p') +(['"]?)([./\w][\w./-]*)\1(?: *\| *sed -n '\d+(?:,\d+)?p')?$/.exec(
        input.trimEnd()
      )
    const file = path(match?.[2])
    if (!file) return []
    paths.push(file)
  }
  return paths
}

function decode(p) {
  const nested = p.type === 'custom_tool_call' && p.name === 'exec'
  let name = p.name,
    fields
  if (nested) {
    const one = script(p.input)
    if (!one || one.skip) return one
    ;({ name, fields } = one)
  } else {
    try {
      fields = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments
    } catch {
      return
    }
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return
  if (!['exec_command', 'shell_command', 'write_stdin', 'wait', 'read_file'].includes(name)) return
  const poll = name === 'write_stdin' || name === 'wait'
  const target = name === 'wait' ? fields.cell_id : fields.session_id
  if (poll && !(Number.isSafeInteger(target) || (typeof target === 'string' && target.length > 0))) return
  if (poll && (Object.hasOwn(fields, 'sessionId') || Object.hasOwn(fields, 'cellId'))) return
  return { nested, name, poll, reads: readPaths(name, fields), target: poll ? String(target) : undefined }
}

const code = (n) => Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31
const outcome = (exit) => ({ exit, status: exit === 0 ? 'completed' : 'failed' })
function response(p) {
  const output = p.output
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    if (output._truncated) return { skip: 'Truncated' }
    if (code(output.exit_code)) {
      if (output.status && output.status !== outcome(output.exit_code).status) return { skip: 'Conflicts' }
      return outcome(output.exit_code)
    }
    if (Number.isSafeInteger(output.session_id)) return { session: String(output.session_id) }
    if (typeof output.success === 'boolean') return { status: output.success ? 'completed' : 'failed' }
  }
  const first = Array.isArray(output) ? output[0]?.text : output
  if (typeof first !== 'string') return
  const head = first.slice(0, 1024).split('\nOutput:\n', 1)[0]
  const cell = /^Script running with cell ID ([\w:.-]+)\nWall time /.exec(head)
  if (cell) return { cell: cell[1] }
  if (head.startsWith('Script completed\nWall time ')) {
    if (!Array.isArray(output) || output.length !== 2 || typeof output[1]?.text !== 'string') return
    const body = output[1].text
    if (body.length > 262144 || body.startsWith('Warning: truncated output')) return { skip: 'Truncated' }
    let obj
    try {
      obj = JSON.parse(body)
    } catch {
      return body.includes('tokens truncated') ? { skip: 'Truncated' } : undefined
    }
    if (
      typeof obj?.chunk_id !== 'string' ||
      typeof obj.output !== 'string' ||
      !Number.isFinite(obj.wall_time_seconds)
    )
      return
    if (code(obj.exit_code) && code(obj.session_id)) return { skip: 'Conflicts' }
    if (code(obj.exit_code)) return { ...outcome(obj.exit_code), printed: true }
    if (code(obj.session_id)) return { session: String(obj.session_id), printed: true }
    return
  }
  if (!first.slice(0, 1024).includes('\nOutput:\n')) return
  const header =
    /^(?:Chunk ID: [\w-]+\n)?Wall time: [\d.]+ seconds\nProcess (?:exited with code (-?\d+)|running with session ID (\d+))(?:\nOriginal token count: \d+)?$/.exec(
      head
    )
  if (header?.[2]) return { session: header[2] }
  if (header && code(Number(header[1]))) return outcome(Number(header[1]))
}

function unique(map, key, value) {
  map.set(key, map.has(key) ? null : value)
}

export class ExecutionEvidence {
  calls = []
  ids = new Set()
  repeated = new Set()
  outputs = new Map()
  // An item ID for a nested command is an independent UUID. A process
  // number may be recycled. Compare only unique, same-turn claims, and
  // never use these events to choose the owner of a poll.
  commands = new Map()
  launches = new Map()
  terminals = []
  observe(row, line, turn) {
    if (row?.type === 'event_msg' && row.payload?.type === 'item_completed') {
      const { item, turn_id } = row.payload
      if (
        item?.type === 'CommandExecution' &&
        item.source === 'unified_exec_startup' &&
        typeof item.process_id === 'string'
      ) {
        unique(this.commands, item.process_id, { turn: turn_id, status: item.status, exit: item.exit_code })
      }
    }
    if (row?.type !== 'response_item') return
    const p = row.payload
    const id = p?.call_id
    if (typeof id !== 'string' || !id || id.length > 256) return
    if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      unique(this.outputs, id, { line, ...response(p) })
    } else if (['custom_tool_call', 'function_call'].includes(p.type)) {
      if (this.ids.has(id)) this.repeated.add(id)
      this.ids.add(id)
      if (['exec', 'wait', 'write_stdin', 'exec_command', 'shell_command', 'read_file'].includes(p.name)) {
        this.calls.push({ id, line, turn, ...decode(p) })
      }
    }
  }

  verify(result, analysis, runs, stats, check) {
    const tools = new Map(),
      processes = new Map(),
      files = new Map(),
      batches = new Map()
    const key = (line, nested) => line * 2 + Number(nested)
    for (const t of result.activity.tools)
      unique(tools, key(t.sourceRefs[0]?.line, t.origin === 'exec-nested'), t)
    for (const r of runs) unique(processes, r.sourceRefs[0]?.line, r)
    for (const b of analysis.executions)
      unique(batches, b.sourceRefs[0]?.line, new Set(b.sourceRefs.map((s) => s.line)))
    for (const f of result.fileAudit.reads) {
      for (const o of f.occurrences) {
        const line = o.sourceRef?.line
        if (!files.has(line)) files.set(line, [])
        files.get(line).push({ path: f.path, callId: o.callId, status: o.status })
      }
    }
    const sessions = new Map(),
      cells = new Map()
    const observe = (t, c) => {
      check('execution call', t?.callId === (c.nested ? c.id + ':0' : c.id) && t?.normalizedName === c.name)
      check(
        'execution result',
        t?.sourceRefs.some((s) => s.line === c.out.line)
      )
    }
    const terminal = (origin, out) => {
      const t = origin.tool,
        run = origin.run
      check('terminal tool', t?.status === out.status && t.sourceRefs.some((s) => s.line === out.line))
      if (origin.name !== 'read_file') {
        check('process result', run?.status === out.status && run.sourceRefs.some((s) => s.line === out.line))
        if (out.exit !== undefined) {
          stats.checkedExits++
          check('process exit', run?.exitCode === out.exit)
          if (origin.session) this.terminals.push({ origin, out })
        }
      }
      if (!origin.reads.length) return
      const remaining = [...(files.get(origin.line) ?? [])]
      check('read count', remaining.length === origin.reads.length)
      for (const path of origin.reads) {
        stats.checkedReads++
        const index = remaining.findIndex(
          (f) =>
            f.callId === t?.callId &&
            (f.path === path || (!path.startsWith('/') && f.path.endsWith('/' + path)))
        )
        check('read source', index >= 0)
        if (index >= 0) check('read outcome', remaining.splice(index, 1)[0].status === out.status)
      }
    }
    Object.assign(stats, {
      executionCalls: this.calls.length,
      executionChecked: 0,
      executionUnsupported: 0,
      executionTruncated: 0,
      executionMissing: 0,
      executionConflicts: 0,
      checkedTargets: 0,
      checkedExits: 0,
      commandExitAgreements: 0,
      commandExitConflicts: 0,
      reusedProcessIds: [...this.commands.values()].filter((x) => x === null).length,
      checkedReads: 0
    })
    const events = []
    for (const c of this.calls) {
      const out = this.outputs.get(c.id)
      if (this.repeated.has(c.id) || out === null) {
        stats.executionConflicts++
        continue
      }
      if (!out) {
        stats.executionMissing++
        continue
      }
      if (c.skip || out.skip) {
        stats['execution' + (c.skip ?? out.skip)]++
        continue
      }
      if (
        !c.name ||
        (!out.status && !out.session && !out.cell) ||
        (out.printed && !c.nested && c.name !== 'wait')
      ) {
        stats.executionUnsupported++
        continue
      }
      c.out = out
      events.push({ line: c.line, c }, { line: Math.max(c.line, out.line), c, output: true })
    }
    // Claims become visible only after both the call and its result. A
    // completion received after another poll cannot change that poll's owner.
    for (const { c, output } of events.sort((a, b) => a.line - b.line)) {
      const map = c.name === 'wait' ? cells : sessions
      if (!output) {
        if (c.poll) {
          c.owner = map.get(c.target)
          if (!c.owner) {
            if (c.owner === null) stats.executionConflicts++
            else stats.executionMissing++
            continue
          }
        } else {
          c.owner = c
          c.run = processes.get(c.line)
          if (c.name !== 'read_file')
            check('process identity', c.run?.callId === (c.nested ? c.id + ':0' : c.id))
        }
        c.tool = tools.get(key(c.line, c.nested))
        continue
      }
      const owner = c.owner
      if (!owner) continue
      const out = c.out
      stats.executionChecked++
      observe(c.tool, c)
      const refs = batches.get(owner.line)
      check('execution batch', refs?.has(c.line) && refs.has(out.line))
      if (c.poll) {
        stats.checkedTargets++
        check('continuation target', !!owner.tool && c.tool?.continuationTargetId === owner.tool.id)
        check(
          'process continuation',
          owner.run?.continuationCallIds.includes(c.tool?.callId) &&
            [c.line, out.line].every((line) => owner.run.sourceRefs.some((s) => s.line === line))
        )
        if ((!out.session && !out.cell) || c.name === 'wait') map.delete(c.target)
      }
      if (out.session || out.cell) {
        const live = out.cell ? cells : sessions
        const id = out.cell ?? out.session
        if (out.session && !owner.session) {
          owner.session = out.session
          unique(this.launches, out.session, owner)
        }
        if (live.get(id) !== owner) unique(live, id, owner)
      }
      if (out.status) terminal(owner, out)
    }
    for (const { origin, out } of this.terminals) {
      const item = this.commands.get(origin.session)
      if (
        !origin.turn ||
        item?.turn !== origin.turn ||
        this.launches.get(origin.session) !== origin ||
        !code(item.exit)
      )
        continue
      if (item.exit === out.exit && item.status === out.status) stats.commandExitAgreements++
      else stats.commandExitConflicts++
    }
    check(
      'execution partition',
      stats.executionCalls ===
        stats.executionChecked +
          stats.executionUnsupported +
          stats.executionMissing +
          stats.executionConflicts +
          stats.executionTruncated
    )
  }
}
