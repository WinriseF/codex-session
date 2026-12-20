import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { inspectTrace } from '@winrisef/codex-session'
import { analyzeDetail, parseDetail, searchFile, SearchCache } from '@winrisef/codex-session/audit'
import { filterFiles, mergeFiles } from '@winrisef/codex-session/analytics'

const event = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item } })
const patch = (status, changes, id = 'patch1') => event({ type: 'FileChange', id, status, changes })
const encode = (...items) => Buffer.from('\uFEFF' + items.map((r) => JSON.stringify(r)).join('\r\n\r\n'))
const context = { type: 'turn_context', payload: { turn_id: 't', cwd: '/repo' } }
const diff = '@@ -1 +1,2 @@\n-old\n+new\n+next'
const changes = {
  'src/文.ts': { type: 'update', unified_diff: diff, move_path: 'lib/新.ts' },
  'new.txt': { type: 'add', content: 'first\r\n\r\nlast' },
  'prior.txt': { type: 'delete', content: 'one\ntwo\n' },
  'src/mod.rs': { type: 'update', unified_diff: diff, move_path: null }
}
const data = encode(context, patch('completed', changes))

test('FileChange recovers paginated patch paths, counts, IDs and byte locations', async () => {
  for (const file of [
    new File([data], 'a.jsonl'),
    new File([gzipSync(data)], 'a.jsonl.gz'),
    new File([zstdCompressSync(data)], 'a.jsonl.zst')
  ]) {
    const { result: r } = await parseDetail(file)
    const audit = r.fileAudit
    assert.equal(audit.patchAttempts, 1)
    assert.equal(audit.failedPatchAttempts, 0)
    assert.equal(r.activity.tools.length, 0)
    const entries = filterFiles(mergeFiles(audit), 'changes', '', 'all')
    assert.deepEqual(
      entries.map(({ path, change: c }) => [path, c.operations[0], c.additions, c.deletions]).sort(),
      [
        ['/repo/lib/新.ts', 'move', 2, 1],
        ['/repo/new.txt', 'create', 3, 0],
        ['/repo/prior.txt', 'delete', 0, 2],
        ['/repo/src/mod.rs', 'modify', 2, 1]
      ]
    )
    const moved = entries.find((e) => e.change.operations.includes('move')).change.patches[0]
    assert.equal(moved.callId, 'patch1')
    assert.equal(moved.oldPath, '/repo/src/文.ts')
    assert.equal(moved.diff, diff)
    const { line, byteStart, byteEnd } = moved.sourceRef
    assert.equal(line, 3)
    assert.deepEqual(JSON.parse(data.subarray(byteStart, byteEnd)), patch('completed', changes))
    const report = await inspectTrace(file)
    assert.deepEqual(report.files.map((f) => [f.path, f.operation, f.source.line]).sort(), [
      ['new.txt', 'add', 3],
      ['prior.txt', 'delete', 3],
      ['src/mod.rs', 'update', 3],
      ['src/文.ts', 'update', 3]
    ])
    assert.ok(report.files.every((f) => f.source.byteStart === byteStart && f.source.byteEnd === byteEnd))
    const cache = new SearchCache()
    for (const query of ['src/文.ts', 'lib/新.ts', 'new.txt', 'prior.txt']) {
      const found = await searchFile({ file, mode: 'files', query }, { cache })
      assert.deepEqual(found.lines, [3])
    }
    cache.clear()
  }
})

test('failed, declined, incomplete and unrelated items never contribute successful writes', async () => {
  const input = encode(
    patch('failed', changes, 'p1'),
    patch('declined', changes, 'p2'),
    patch(undefined, changes, 'p3'),
    patch('in_progress', changes, 'p4'),
    event({ type: 'CommandExecution', status: 'completed', changes }),
    { type: 'event_msg', payload: { type: 'item_started', item: patch('completed', changes).payload.item } },
    { type: 'event_msg', payload: { type: 'agent_message', message: JSON.stringify(changes) } },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** Delete File: prior.txt\n*** End Patch',
        call_id: 'no-result'
      }
    },
    patch('completed', { 'fake.ts': { type: 'unrecognized' } }, 'p5')
  )
  const {
    result: { fileAudit: audit }
  } = await analyzeDetail(input)
  assert.equal(audit.failedPatchAttempts, 2)
  assert.deepEqual(audit.changes, [])
  assert.deepEqual((await inspectTrace(input)).files, [])
})

test('chunked modern and legacy patch records keep separate sources and skip unrelated item bodies', async () => {
  const input = encode(
    context,
    event({ type: 'CommandExecution', status: 'completed', aggregated_output: 'x'.repeat(300000) }),
    {
      type: 'event_msg',
      payload: {
        type: 'patch_apply_end',
        success: true,
        changes: { 'a.ts': { type: 'update', unified_diff: diff } }
      }
    },
    patch('completed', { 'a.ts': { type: 'update', unified_diff: '+' + 'b'.repeat(80000) } })
  )
  async function* chunks() {
    for (let i = 0; i < input.length; i += 1543) yield input.subarray(i, i + 1543)
  }
  const {
    result: { fileAudit: audit }
  } = await analyzeDetail(chunks(), { shell: false, maxRecordBytes: 100000 })
  assert.equal(audit.patchAttempts, 2)
  assert.equal(audit.changes.length, 1)
  assert.deepEqual(
    audit.changes[0].patches.map((p) => p.sourceRef.line),
    [5, 7]
  )
  const trace = await inspectTrace(chunks())
  assert.deepEqual(
    trace.files.map((f) => f.source.line),
    [5, 7]
  )
  assert.equal(trace.truncatedRecords, 0)
})

test('structured paths can be extensionless or contain literal shell characters', async () => {
  const input = encode(
    context,
    patch('completed', { NOTICE: { type: 'add', content: 'a' }, $file: { type: 'delete', content: 'b' } }),
    event({ type: 'FileChange', status: 'completed', success: false, changes }),
    event({ type: 'FileChange', status: 'completed', exit_code: 1, changes })
  )
  const {
    result: { fileAudit }
  } = await analyzeDetail(input)
  assert.deepEqual(fileAudit.changes.map((f) => f.path).sort(), ['/repo/$file', '/repo/NOTICE'])
  assert.deepEqual((await inspectTrace(input)).files.map((f) => f.path).sort(), ['$file', 'NOTICE'])
})

test('oversized paths are marked in the bounded trace without hiding other changes', async () => {
  const input = encode(
    patch('completed', { ['x'.repeat(257)]: { type: 'delete' }, 'short.ts': { type: 'add', content: 'a' } })
  )
  const report = await inspectTrace(input)
  assert.equal(report.truncatedRecords, 1)
  assert.deepEqual(
    report.files.map((f) => f.path),
    ['short.ts']
  )
  assert.equal((await analyzeDetail(input)).result.fileAudit.changes.length, 2)
})

test('a read and a confirmed patch share one file entry without adding a tool call', async () => {
  const call = {
    type: 'response_item',
    payload: { type: 'function_call', call_id: 'read', name: 'read_file', arguments: '{"path":"src/mod.rs"}' }
  }
  const result = {
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: 'read', output: { success: true } }
  }
  const request = {
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'apply_patch',
      call_id: 'patch1',
      input: '*** Begin Patch\n*** Update File: src/mod.rs\n@@\n-old\n+new\n*** End Patch'
    }
  }
  const { result: detail } = await analyzeDetail(
    encode(context, call, result, request, patch('completed', { 'src/mod.rs': changes['src/mod.rs'] }))
  )
  const entries = mergeFiles(detail.fileAudit)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].read.count, 1)
  assert.equal(entries[0].change.patches.length, 1)
  assert.equal(detail.activity.tools.filter((t) => t.normalizedName === 'apply_patch').length, 1)
})

test('legacy and paginated patch projections agree on missing, conflicting and failed outcomes', async () => {
  const change = { 'a.ts': { type: 'update', unified_diff: diff } }
  const old = (fields) => ({
    type: 'event_msg',
    payload: { type: 'patch_apply_end', changes: change, ...fields }
  })
  const input = encode(
    old({ status: 'completed' }),
    old({ success: true, status: 'declined' }),
    old({ exit_code: 0 }),
    old({ status: 'failed' }),
    patch('completed', change),
    patch('failed', change),
    patch(undefined, change)
  )
  const {
    result: { fileAudit: a }
  } = await analyzeDetail(input)
  assert.equal(a.patchAttempts, 4)
  assert.equal(a.failedPatchAttempts, 2)
  assert.deepEqual(
    a.changes[0].patches.map((p) => p.sourceRef.line),
    [1, 9]
  )
  assert.deepEqual(
    (await inspectTrace(input)).files.map((p) => p.source.line),
    [1, 9]
  )
})
