import { test } from 'node:test'
import assert from 'node:assert/strict'
import { refresh } from '../examples/refresh.mjs'

test('skip only successful, explicitly versioned inputs and discard vanished entries', async () => {
  const opened = []
  function entry(id, revision, valid = true) {
    return {
      id,
      revision,
      open() {
        opened.push(id)
        return new Blob([valid ? JSON.stringify({ type: 'session_meta', payload: { id } }) : '!'])
      }
    }
  }
  const first = await refresh([
    entry('a', 1),
    entry('b', 1),
    entry('gone', 1),
    entry('retry', 1, false),
    entry('unknown')
  ])
  assert.equal(first.get('retry').error.code, 'NO_CODEX_RECORDS')
  opened.length = 0
  const second = await refresh([entry('b', 2), entry('a', 1), entry('unknown'), entry('retry', 1)], first)
  assert.deepEqual([...second.keys()], ['b', 'a', 'unknown', 'retry'])
  assert.deepEqual(opened, ['b', 'unknown', 'retry'])
  assert.equal(second.get('a'), first.get('a'))
  assert.equal(second.get('retry').summary.meta.id, 'retry')
  assert.notEqual(second.get('b'), first.get('b'))
  assert.ok(first.has('gone'))
  await assert.rejects(refresh([entry('a', 2), entry('a', 3)], first), /Duplicate/)
  await assert.rejects(refresh([entry('a', 1)], first, AbortSignal.abort()), { code: 'ABORTED' })
})
