import test from 'node:test'
import assert from 'node:assert/strict'
import { versionOf } from '@winrisef/codex-session/analytics'
import { SearchCache, searchFile } from '@winrisef/codex-session/audit'

const file = (word) =>
  new File(
    [
      [
        { type: 'response_item', payload: { type: 'message', role: 'user', content: word } },
        { type: 'event_msg', payload: { type: 'error', message: word } },
        {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'FileChange',
              id: 'patch',
              status: 'completed',
              changes: { [word + '.ts']: { type: 'add', content: 'body' } }
            }
          }
        }
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')
    ],
    'same.jsonl',
    { lastModified: 42 }
  )
const search = (cache, file, query, mode = 'messages') =>
  searchFile({ file, query, mode }, { cache, key: 'one' })

for (const mode of ['messages', 'tools', 'files']) {
  test('a replacement with identical metadata never reuses stale ' + mode, async () => {
    const cache = new SearchCache()
    const old = file('before'),
      replacement = file('second')
    assert.equal(versionOf('one', old), versionOf('one', replacement))
    assert.equal((await search(cache, old, 'before', mode)).count, 1)
    cache.prune(new Set([versionOf('one', replacement)]))
    for (const query of ['before', 'second']) {
      const expected = await search(undefined, replacement, query, mode)
      assert.equal(expected.count, query === 'before' ? 0 : 1)
      assert.deepEqual(await search(cache, replacement, query, mode), expected)
    }
    assert.equal((await search(cache, old, 'before', mode)).count, 1)
    cache.clear()
  })
}

for (const operation of ['replace', 'prune', 'clear']) {
  test('a late search cannot restore removed data after ' + operation, async () => {
    const cache = new SearchCache()
    const old = file('before'),
      replacement = file('second')
    const bytes = new Uint8Array(await old.arrayBuffer())
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    old.stream = () =>
      new ReadableStream({
        async start(controller) {
          entered.resolve()
          await release.promise
          controller.enqueue(bytes)
          controller.close()
        }
      })
    const pending = search(cache, old, 'before')
    await entered.promise
    try {
      if (operation === 'prune') cache.prune(new Set([versionOf('different', replacement)]))
      if (operation === 'clear') cache.clear()
      assert.equal((await search(cache, replacement, 'second')).count, 1)
    } finally {
      release.resolve()
    }
    assert.equal((await pending).count, 1)
    assert.equal((await search(cache, replacement, 'second')).count, 1)
    let reads = 0
    const original = File.prototype.stream.bind(old)
    old.stream = () => {
      reads++
      return original()
    }
    assert.equal((await search(cache, old, 'before')).count, 1)
    if (operation !== 'replace') assert.equal(reads, 1)
    cache.clear()
  })
}

test('a move only matches the old path on the move line', async () => {
  const records = ['old.ts', 'dst.ts', 'next.ts'].map((path, i) =>
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'FileChange',
          id: 'p' + i,
          status: 'completed',
          changes: {
            [path]: { type: 'update', move_path: i === 1 ? null : 'dst.ts', unified_diff: '-a\n+b' }
          }
        }
      }
    })
  )
  const input = new File([records.join('\n\n')], 'moves.jsonl')
  for (const cache of [undefined, new SearchCache()]) {
    for (const [query, lines] of [
      ['dst.ts', [1, 3, 5]],
      ['old.ts', [1]],
      ['next.ts', [5]]
    ]) {
      assert.deepEqual((await search(cache, input, query, 'files')).lines, lines)
    }
  }
})
