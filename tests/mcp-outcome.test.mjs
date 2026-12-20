import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeDetail } from '@winrisef/codex-session/audit'

const context = { type: 'turn_context', payload: { turn_id: 'a', cwd: '/repo' } }
const call = (id, fields = {}) => ({
  type: 'response_item',
  payload: {
    type: 'function_call',
    namespace: 'mcp__store',
    name: 'fetch',
    call_id: id,
    arguments: '{}',
    ...fields
  }
})
const output = (id, output = 'unstructured') => ({
  type: 'response_item',
  payload: { type: 'function_call_output', call_id: id, output }
})
const end = (id, fields = {}, turn_id = 'a') => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    turn_id,
    item: {
      type: 'McpToolCall',
      id,
      server: 'store',
      tool: 'fetch',
      status: 'completed',
      result: { isError: false },
      ...fields
    }
  }
})
async function parse(...rows) {
  const input = Buffer.from([context, ...rows].map((row) => JSON.stringify(row)).join('\n'))
  return (await analyzeDetail(input, { shell: false, maxRecordBytes: 4096 })).result
}

test('paginated MCP outcomes attach to the named direct call without adding invocations or buffering results', async () => {
  const r = await parse(
    call('one'),
    end('one', { result: { content: [{ text: 'large'.repeat(80000) }], isError: false } }),
    output('one'),
    call('two'),
    output('two'),
    end('two', { status: 'failed', result: { isError: true } }),
    call('three'),
    end('three', { status: 'failed', error: { message: 'synthetic' }, result: null })
  )
  assert.deepEqual(
    r.activity.tools.map((t) => [t.callId, t.category, t.status]),
    [
      ['one', 'mcp', 'completed'],
      ['two', 'mcp', 'failed'],
      ['three', 'mcp', 'failed']
    ]
  )
  assert.deepEqual(
    r.activity.tools.map((t) => t.sourceRefs.map((x) => x.line).sort()),
    [
      [2, 3, 4],
      [5, 6, 7],
      [8, 9]
    ]
  )
  assert.equal(
    r.diagnostics.some((d) => d.code === 'TOOL_RESULT_MISSING'),
    false
  )
  assert.partialDeepStrictEqual(
    r.activity.categories.find((c) => c.category === 'mcp'),
    { callCount: 3, completedCount: 1, failedCount: 2 }
  )
})

test('MCP results require a unique matching turn, ID, server, tool and terminal outcome', async () => {
  for (const items of [
    [end('other')],
    [end('s', {}, 'b')],
    [end('s', { tool: 'other' })],
    [end('s', { server: 'other' })],
    [end('s', { status: 'inProgress' })],
    [end('s', { result: { isError: true } })],
    [end('s', { error: { message: 'failed' } })],
    [end('s'), end('s')],
    [end('s', { status: 'failed' }), end('s')]
  ]) {
    const r = await parse(call('s'), ...items, output('s'))
    assert.equal(r.activity.tools.length, 1)
    assert.equal(r.activity.tools[0].status, 'unknown')
  }
  const wrong = await parse(call('s', { namespace: undefined }), end('s'), output('s'))
  assert.equal(wrong.activity.tools[0].status, 'unknown')
  const reused = await parse(call('s'), output('s'), call('s'), end('s'), output('s'))
  assert.deepEqual(
    reused.activity.tools.map((t) => t.status),
    ['unknown', 'unknown']
  )
})

test('MCP file reads use confirmed outcomes and contradictory results stay unknown', async () => {
  const r = await parse(
    call('x', { name: 'read_file', arguments: '{"path":"notes.md"}' }),
    end('x', { tool: 'read_file' }),
    output('x'),
    call('y'),
    end('y'),
    output('y', { success: false })
  )
  assert.equal(r.fileAudit.reads[0].occurrences[0].status, 'completed')
  assert.equal(r.activity.tools[1].status, 'unknown')
  assert.ok(r.diagnostics.some((d) => d.code === 'TOOL_RESULT_CONFLICT'))
})

test('MCP completion can precede the call but cannot cross turns or reuse another ID', async () => {
  const r = await parse(
    end('s'),
    call('s'),
    output('s'),
    { type: 'turn_context', payload: { turn_id: 'b' } },
    call('s'),
    output('s')
  )
  assert.deepEqual(
    r.activity.tools.map((t) => t.status),
    ['completed', 'unknown']
  )
  assert.deepEqual(
    r.activity.tools.map((t) => t.sourceRefs.map((ref) => ref.line)),
    [
      [3, 2, 4],
      [6, 7]
    ]
  )
})
