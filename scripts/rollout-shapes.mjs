// Only fixed counter names may leave the local verifier. See docs/codex-rollout.md.
const itemCounters = new Map([
  ['CommandExecution', 'commandItems'],
  ['FunctionCallOutput', 'completedToolOutputs'],
  ['UserMessage', 'userItems'],
  ['AgentMessage', 'agentItems'],
  ['Reasoning', 'reasoningItems'],
  ['ContextCompaction', 'compactionItems'],
  ['FileChange', 'fileChangeItems'],
  ['McpToolCall', 'mcpItems'],
  ['ImageView', 'imageItems'],
  ['Extension', 'extensionItems']
])

export function observeRolloutShape(row, stats) {
  const count = (key) => {
    stats[key] = (stats[key] ?? 0) + 1
  }
  if (Number.isSafeInteger(row?.ordinal)) count('withOrdinal')
  if (Array.isArray(row?.images) && row.images.length) count('imageEnvelopes')
  const p = row?.payload
  switch (row?.type) {
    case 'event_msg':
      if (p?.type === 'item_completed') {
        count('completedItems')
        count(itemCounters.get(p.item?.type) ?? 'otherCompletedItems')
        if (p.item?.type === 'CommandExecution') {
          const { duration, exit_code: code, status } = p.item
          if (
            Number.isSafeInteger(duration?.secs) &&
            duration.secs >= 0 &&
            Number.isInteger(duration.nanos) &&
            duration.nanos >= 0 &&
            duration.nanos < 1e9
          )
            count('commandTimed')
          const valid = Number.isInteger(code) && code >= -(2 ** 31) && code < 2 ** 31
          if (valid) count('commandExitCodes')
          if (
            (code != null && !valid) ||
            !['completed', 'failed', 'declined', 'in_progress'].includes(status)
          )
            count('commandUnknown')
          else if (
            valid &&
            ['completed', 'failed'].includes(status) &&
            (status === 'completed') !== (code === 0)
          )
            count('commandConflicts')
          else if (status === 'completed') count('commandCompleted')
          else if (status === 'failed') count('commandFailed')
          else if (status === 'declined') count('commandDeclined')
          else count('commandInProgress')
        }
      }
      if (p?.type === 'exec_command_end') count('legacyCommandEnds')
      if (p?.type === 'turn_started' || p?.type === 'turn_complete') count('turnAliases')
      if (
        ['task_started', 'turn_started', 'task_complete', 'turn_complete', 'turn_aborted'].includes(p?.type)
      ) {
        if (Number.isSafeInteger(p.started_at)) count('turnStartSeconds')
        if (Number.isSafeInteger(p.completed_at)) count('turnEndSeconds')
      }
      if (p?.type === 'token_count') count('tokenCountEvents')
      break
    case 'token_usage_record':
      if (p?.turn_token_usage) count('withTurnUsage')
      if (p?.thread_token_usage) count('withThreadUsage')
      if (typeof p?.model !== 'string') count('responsesWithoutModel')
      break
    case 'compacted':
      if (p?.latest_token_usage_record) count('compactedUsageSnapshots')
      break
    case 'response_item': {
      if (p?.type !== 'function_call_output' && p?.type !== 'custom_tool_call_output') break
      const first = Array.isArray(p.output) ? p.output[0]?.text : p.output
      if (typeof first !== 'string') break
      const line = first.slice(0, 128).split('\n', 1)[0]
      if (line === 'Script completed') count('scriptsCompleted')
      if (line === 'Script failed') count('scriptsFailed')
      if (line === 'Script terminated') count('scriptsTerminated')
      if (line.startsWith('Script running with cell ID ')) count('scriptsRunning')
      break
    }
    case 'session_meta':
    case 'turn_context':
    case 'world_state':
    case 'rollback':
      break
    case 'inter_agent_communication':
    case 'inter_agent_communication_metadata':
    case 'dynamic_tools_updated':
    case 'retained_context':
    case 'security_risk_score':
    case 'realtime_item':
      count('additionalProtocolRows')
      break
    default:
      count('otherRolloutRows')
  }
}

export function checkCommandInventory(stats, inventory, check) {
  const actual = inventory.commandOutcomes
  for (const [kind, key] of itemCounters) {
    check(key, (inventory.completedItems[kind]?.records ?? 0) === (stats[key] ?? 0))
  }
  check('command inventory present', Boolean(actual) === Boolean(stats.commandItems))
  for (const [key, count] of [
    ['completed', stats.commandCompleted],
    ['failed', stats.commandFailed],
    ['declined', stats.commandDeclined],
    ['inProgress', stats.commandInProgress],
    ['conflicts', stats.commandConflicts],
    ['unknown', stats.commandUnknown],
    ['withDuration', stats.commandTimed],
    ['withExitCode', stats.commandExitCodes]
  ])
    check('command ' + key, (actual?.[key] ?? 0) === (count ?? 0))
}
