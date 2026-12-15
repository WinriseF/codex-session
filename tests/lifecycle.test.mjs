import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createEngine } from '../dist/index.js'

const row = new TextEncoder().encode('{"type":"event_msg"}\n')

test('aborting or disposing while paused releases the reader without another pull', async () => {
  for (const dispose of [false, true]) {
    const engine = await createEngine()
    const ctrl = new AbortController()
    let cancelled = 0
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(row)
      },
      cancel() {
        cancelled++
      }
    })
    const scan = engine.scan(source, { signal: ctrl.signal })
    assert.equal((await scan.next()).value.records.length, 1)
    assert.ok(source.locked)
    if (dispose) engine.dispose()
    else ctrl.abort()
    await tick()
    assert.equal(source.locked, false)
    assert.equal(cancelled, 1)
    if (!dispose) assert.equal((await engine.summarize(row)).recordCount, 1)
    await assert.rejects(scan.next(), { code: 'ABORTED' })
    assert.equal(cancelled, 1)
  }
})

test('the last unterminated batch has the same cancellation contract', async () => {
  const engine = await createEngine()
  const ctrl = new AbortController()
  const scan = engine.scan(row.subarray(0, -1), { signal: ctrl.signal })
  assert.equal((await scan.next()).value.records[0].byteEnd, row.length - 1)
  ctrl.abort()
  await assert.rejects(scan.next(), { code: 'ABORTED' })
  assert.equal((await engine.summarize(row)).recordCount, 1)
})

test('a broken producer cleanup cannot mask cancellation', async () => {
  const engine = await createEngine()
  const ctrl = new AbortController()
  let cleaned = false
  const input = {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      return new Promise(() => {})
    },
    return() {
      cleaned = true
      throw Error('sensitive')
    }
  }
  const task = engine.summarize(input, { signal: ctrl.signal })
  await tick()
  ctrl.abort()
  await assert.rejects(task, { code: 'ABORTED' })
  assert.ok(cleaned)
})

test('pre-abort and abort from final progress do not return a summary', async () => {
  const engine = await createEngine()
  let pulls = 0
  async function* data() {
    pulls++
    yield row
  }
  const ctrl = new AbortController()
  await assert.rejects(engine.summarize(data(), { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  assert.equal(pulls, 0)
  await assert.rejects(
    engine.summarize(data(), {
      signal: ctrl.signal,
      onProgress() {
        ctrl.abort()
      }
    }),
    { code: 'ABORTED' }
  )
  assert.equal(pulls, 1)
  assert.equal((await engine.summarize(row)).bytesRead, row.length)
})

test('empty chunks still allow a timer to cancel a producer', async () => {
  const engine = await createEngine()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 0)
  async function* empty() {
    const until = performance.now() + 250
    while (performance.now() < until) yield new Uint8Array()
  }
  try {
    await assert.rejects(engine.summarize(empty(), { signal: ctrl.signal }), { code: 'ABORTED' })
  } finally {
    clearTimeout(timer)
  }
})
