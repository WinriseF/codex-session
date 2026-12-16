import { asObject, asString, type RecordEnvelope } from './record-utils.js'
import { processOutputPreview, toolLeafName, type parseToolResult } from './tool-record.js'
import type { ProcessRun, EventStatus, ToolActivity } from './types.js'
function displayArgument(value: string) {
  if (value && !/[\s"'`;|&<>(){}\[\]]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
}

export function commandInput(input: unknown) {
  const object = asObject(input)
  const rawCommand = object?.cmd ?? object?.command
  const argv =
    Array.isArray(rawCommand) && rawCommand.every((item) => typeof item === 'string') ? rawCommand : undefined
  return {
    command: asString(rawCommand) ?? argv?.map(displayArgument).join(' '),
    argv,
    cwd: asString(object?.workdir) ?? asString(object?.cwd) ?? asString(object?.working_directory),
    shell: asString(object?.shell)
  }
}

function appendOutput(current: string | undefined, next: string) {
  if (!next) return current
  const value = current ? `${current}\n${next}` : next
  return processOutputPreview(value)
}

export interface ProcessLink {
  tool: number
  status: EventStatus
  refs: number[]
  results: number[]
  continuations: number[]
}
export type Command = ReturnType<typeof commandInput>
export function renderProcess(
  link: ProcessLink,
  tools: ToolActivity[],
  rows: RecordEnvelope[],
  results: Map<number, ReturnType<typeof parseToolResult>>,
  parsed: Command,
  cwd?: string
): ProcessRun {
  const tool = tools[link.tool]
  const process: ProcessRun = {
    id: 'process-' + tool.callId,
    sequence: tool.sequence,
    callId: tool.callId,
    parentCallId: tool.parentCallId,
    turnId: tool.turnId,
    timestamp: rows[Math.floor(tool.sequence) - 1].record?.timestamp,
    toolName: tool.name,
    command: parsed.command!,
    argv: parsed.argv,
    executionMode: toolLeafName(tool.name) === 'local_shell_call' ? 'argv' : 'shell',
    cwd: parsed.cwd ?? cwd,
    shellHint: parsed.shell,
    status: link.status,
    continuationCallIds: link.continuations.map((i) => tools[i].callId!),
    sourceRefs: link.refs.map((n) => rows[n - 1].sourceRef)
  }
  for (const row of link.results) {
    const next = results.get(row)!
    process.output = appendOutput(process.output, next.output)
    process.exitCode = next.exitCode ?? process.exitCode
    process.sessionId = next.sessionId ?? process.sessionId
    process.cellId = next.cellId ?? process.cellId
  }
  return process
}
