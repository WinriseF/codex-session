import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import { parse } from './rollout-helpers.mjs'
function record(sequence, type, payload) {
  return {
    sequence,
    sourceRef: { line: sequence, byteStart: sequence * 100, byteEnd: sequence * 100 + 90 },
    record: { timestamp: `2026-01-01T00:00:${String(sequence).padStart(2, '0')}.000Z`, type, payload }
  }
}
describe('parseCodexSession', () => {
  it('按 call_id 关联结果先出现的明确读取工具', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', { type: 'function_call_output', call_id: 'late', output: 'done' }),
      record(3, 'response_item', {
        type: 'function_call',
        name: 'read_file',
        call_id: 'late',
        arguments: '{"path":"src/b.ts"}'
      })
    ])
    assert.partialDeepStrictEqual(result.fileAudit.reads, [{ path: 'src/b.ts', count: 1 }])
    assert.equal(
      result.diagnostics.some((item) => item.code === 'TOOL_CALL_MISSING'),
      false
    )
  })
  it('将唯一的内层 exec_command 结果聚合为一次进程', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'turn_context', { turn_id: 't1' }),
      record(3, 'response_item', {
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'outer',
        input: "await tools.exec_command({ cmd: 'echo ok', workdir: 'C:\\\\demo' })"
      }),
      record(4, 'response_item', {
        type: 'custom_tool_call_output',
        call_id: 'outer',
        output: [{ type: 'input_text', text: 'Process exited with code 0\\nok' }]
      })
    ])
    assert.equal(result.processes.length, 1)
    assert.partialDeepStrictEqual(result.processes[0], {
      command: 'echo ok',
      status: 'completed',
      exitCode: 0
    })
  })
  it('并行内层调用共享结果时不伪造每条命令成功', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', {
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'outer',
        input:
          "await Promise.all([tools.shell_command({ command: 'git status' }), tools.shell_command({ command: 'docker ps' })])"
      }),
      record(3, 'response_item', {
        type: 'custom_tool_call_output',
        call_id: 'outer',
        output: 'both tools returned'
      })
    ])
    assert.deepEqual(
      result.processes.map((process) => process.command),
      ['git status', 'docker ps']
    )
    assert.equal(
      result.processes.every((process) => process.status === 'unknown'),
      true
    )
  })
  it('保留 local_shell_call 的 argv 边界，并在无退出码时保持未知', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', {
        type: 'local_shell_call',
        call_id: 'local',
        action: {
          type: 'exec',
          command: ['git', 'commit', '-m', 'fix; docker ps'],
          working_directory: 'C:\\demo'
        }
      }),
      record(3, 'response_item', {
        type: 'local_shell_call_output',
        call_id: 'local',
        output: 'created commit'
      })
    ])
    assert.partialDeepStrictEqual(result.processes[0], {
      argv: ['git', 'commit', '-m', 'fix; docker ps'],
      executionMode: 'argv',
      status: 'unknown'
    })
  })
  it('按 cell_id 合并启动、轮询和退出状态', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'start',
        arguments: '{"cmd":"long-job"}'
      }),
      record(3, 'response_item', {
        type: 'function_call_output',
        call_id: 'start',
        output: 'Script running with cell ID cell-1'
      }),
      record(4, 'response_item', {
        type: 'function_call',
        name: 'wait',
        call_id: 'poll',
        arguments: '{"cell_id":"cell-1"}'
      }),
      record(5, 'response_item', {
        type: 'function_call_output',
        call_id: 'poll',
        output: 'Process exited with code 0'
      })
    ])
    assert.equal(result.processes.length, 1)
    assert.partialDeepStrictEqual(result.processes[0], {
      status: 'completed',
      exitCode: 0,
      cellId: 'cell-1',
      continuationCallIds: ['poll']
    })
  })
  it('审计与活动视图共享显式失败状态', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'failed',
        arguments: '{"cmd":"bad-command"}'
      }),
      record(3, 'response_item', {
        type: 'function_call_output',
        call_id: 'failed',
        output: { status: 'failed' }
      })
    ])
    assert.equal(result.processes[0]?.status, 'failed')
    assert.equal(result.activity.tools.find((tool) => tool.callId === 'failed')?.status, 'failed')
  })
  it('保留缺失结果并生成诊断，而不是伪造成功', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'response_item', {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'missing',
        arguments: '{"cmd":"git status"}'
      })
    ])
    assert.equal(result.processes[0]?.status, 'unknown')
    assert.equal(
      result.diagnostics.some((item) => item.code === 'TOOL_RESULT_MISSING'),
      true
    )
  })
  it('失败 patch_apply_end 只计尝试，不计入修改文件', async () => {
    const result = await parse([
      record(1, 'session_meta', { id: 's1' }),
      record(2, 'event_msg', {
        type: 'patch_apply_end',
        success: false,
        changes: { 'src/rejected.ts': { type: 'update', unified_diff: '+bad' } }
      }),
      record(3, 'event_msg', {
        type: 'patch_apply_end',
        success: true,
        changes: { 'src/ok.ts': { type: 'update', unified_diff: '+ok' } }
      })
    ])
    assert.deepEqual(
      result.fileAudit.changes.map((file) => file.path),
      ['src/ok.ts']
    )
    assert.equal(result.fileAudit.failedPatchAttempts, 1)
  })
})
