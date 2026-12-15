import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { createEngine, SessionError, summarizeMany } from '../dist/index.js'

const sample = await readFile('tests/fixtures/usage.jsonl')
const bytes = (id) => new TextEncoder().encode(JSON.stringify({ type: 'session_meta', payload: { id } }))

test('a blocked file does not delay other results or cause unbounded reads', async () => {
  let release
  const slow = new ReadableStream({
    start(c) {
      release = () => {
        c.enqueue(sample)
        c.close()
      }
    }
  })
  const started = []
  const inputs = [slow, bytes('b'), bytes('c')].map((file, i) => () => {
    started.push(i)
    return file
  })
  const progress = []
  const results = summarizeMany(inputs, {
    onProgress: (i, n) => {
      progress[i] = n
    }
  })
  const b = (await results.next()).value
  assert.equal(b.index, 1)
  assert.equal(b.summary.meta.id, 'b')
  await tick()
  assert.deepEqual(started, [0, 1])
  const c = (await results.next()).value
  assert.equal(c.index, 2)
  assert.equal(c.summary.meta.id, 'c')
  release()
  const a = (await results.next()).value
  assert.equal(a.index, 0)
  assert.deepEqual(a.summary, await (await createEngine()).summarize(sample))
  assert.equal((await results.next()).done, true)
  assert.deepEqual(progress, [sample.length, bytes('b').length, bytes('c').length])
  assert.equal(slow.locked, false)
})

test('early exit stops outstanding reads and leaves queued sources unopened', async () => {
  let cancelled = 0,
    opens = 0
  const stream = new ReadableStream({
    cancel() {
      cancelled++
    }
  })
  for await (const result of summarizeMany([
    stream,
    sample,
    () => {
      opens++
      return sample
    }
  ])) {
    assert.equal(result.index, 1)
    break
  }
  assert.equal(stream.locked, false)
  assert.equal(cancelled, 1)
  assert.equal(opens, 0)
})

test('abort cancels all pending readers and does not send failure results', async () => {
  const ctrl = new AbortController()
  const streams = [new ReadableStream(), new ReadableStream()]
  let started
  const ready = new Promise((resolve) => {
    started = resolve
  })
  const next = summarizeMany(
    [
      streams[0],
      () => {
        started()
        return streams[1]
      }
    ],
    { signal: ctrl.signal }
  ).next()
  await ready
  ctrl.abort()
  await assert.rejects(next, { code: 'ABORTED' })
  assert.ok(streams.every((s) => !s.locked))
})

test('serial mode isolates input errors, respects per-file budgets and preserves indexes', async () => {
  const results = await Array.fromAsync(
    summarizeMany(
      [
        () => {
          throw Error('secret')
        },
        new Uint8Array(),
        sample,
        new Blob([bytes('last')])
      ],
      { concurrency: 1, maxSamples: 1 }
    )
  )
  assert.deepEqual(
    results.map((r) => r.index),
    [0, 1, 2, 3]
  )
  assert.deepEqual(
    results.map((r) => r.error?.code),
    ['INPUT_READ', 'NO_CODEX_RECORDS', 'RESOURCE_LIMIT', undefined]
  )
  assert.ok(results[0].error instanceof SessionError)
  assert.ok(!String(results[0].error).includes('secret'))
  assert.equal(results[3].summary.meta.id, 'last')
})

test('invalid batch options, initialization failure and pre-abort open no inputs', async () => {
  let opens = 0
  const inputs = [
    () => {
      opens++
      return sample
    }
  ]
  assert.deepEqual(await Array.fromAsync(summarizeMany([])), [])
  for (const [options, code] of [
    [{ concurrency: 3 }, 'RESOURCE_LIMIT'],
    [{ maxDiagnostics: -1 }, 'RESOURCE_LIMIT'],
    [{ wasm: new Uint8Array() }, 'WASM_INIT'],
    [{ signal: AbortSignal.abort() }, 'ABORTED']
  ])
    await assert.rejects(summarizeMany(inputs, options).next(), { code })
  assert.equal(opens, 0)
})
