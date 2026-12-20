import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createEngine, decodeInput, indexedRecords } from '../dist/index.js'
import {
  conversationPages,
  createTraceReader,
  extractEvent,
  searchTools,
  searchTrace
} from '../dist/audit/index.js'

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

test('producer failures stay private and distinct from invalid compressed data', async () => {
  const failed = { name: 'SessionError', code: 'INPUT_READ', message: 'INPUT_READ' }
  const bad = {
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      throw new Error('private contents')
    },
    return() {
      return new Promise(() => {})
    }
  }
  for (const compression of ['none', 'gzip', 'zstd'])
    await assert.rejects(Array.fromAsync(decodeInput({ input: bad, compression })), failed)
  await assert.rejects(searchTools(bad, 'x'), failed)
  await assert.rejects(searchTrace(bad, 'x'), failed)
  await assert.rejects(Array.fromAsync(conversationPages(bad)), failed)
  await assert.rejects(extractEvent(bad, { refs: [{ line: 1, byteStart: 0, byteEnd: 1 }] }), failed)
  const broken = new Blob([row])
  broken.stream = () => {
    throw new Error('private path')
  }
  await assert.rejects(Array.fromAsync(decodeInput(broken)), failed)
  async function* wrongType() {
    yield 'private contents'
  }
  await assert.rejects(Array.fromAsync(conversationPages(wrongType())), failed)
})

test('a failed indexed read neither exposes a JSON excerpt nor poisons retries', async () => {
  const file = new Blob([row])
  const [record] = await Array.fromAsync(indexedRecords(file))
  const failed = { code: 'INPUT_READ', message: 'INPUT_READ' }
  file.slice = () => new Blob([row.subarray(0, -1)])
  await assert.rejects(record.read(), failed)
  file.slice = () => new Blob(['secret'.padEnd(row.length)])
  await assert.rejects(record.read(), failed)
  file.slice = () => ({ size: row.length, arrayBuffer: async () => new ArrayBuffer(1) })
  await assert.rejects(record.read(), failed)
  delete file.slice
  assert.deepEqual(await record.read(), { type: 'event_msg' })
})

test('cancelling a pending query releases only its wait on the shared trace index', async () => {
  const data = Buffer.from('{"type":"event_msg","payload":{"type":"user_message","message":"visible"}}')
  const file = new File([data], 'trace.jsonl')
  let finish
  const stream = new ReadableStream({
    start(controller) {
      finish = () => {
        controller.enqueue(data)
        controller.close()
      }
    }
  })
  let reads = 0
  file.stream = () => {
    reads++
    return stream
  }
  const reader = createTraceReader(file)
  const cancel = new AbortController()
  const abandoned = reader.search('first', cancel.signal)
  const remaining = reader.search('visible')
  try {
    await tick()
    assert.ok(stream.locked)
    cancel.abort()
    await assert.rejects(Promise.race([abandoned, tick()]), { name: 'AbortError' })
    assert.ok(stream.locked)
  } finally {
    finish()
  }
  try {
    assert.deepEqual(await remaining, [1])
    assert.deepEqual(await reader.search('missing'), [])
    assert.equal(reads, 1)
    assert.equal(stream.locked, false)
  } finally {
    reader.dispose()
  }
})

test('immediate cancellation observes later failures of a shared index and permits retry', async (t) => {
  const file = new File([row], 'trace.jsonl')
  const stream = new ReadableStream({
    start(controller) {
      controller.error(new Error('provider failed'))
    }
  })
  file.stream = () => stream
  const reader = createTraceReader(file)
  t.after(() => reader.dispose())
  const ctrl = new AbortController()
  const search = reader.search('first', ctrl.signal)
  ctrl.abort()
  await assert.rejects(search, { name: 'AbortError' })
  await tick()
  assert.equal(stream.locked, false)
  delete file.stream
  assert.deepEqual(await reader.search('retry'), [])
})
