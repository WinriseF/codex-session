import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createEngine } from '../dist/index.js'

const module = await WebAssembly.compile(await readFile('dist/session.wasm'))
const encode = (text) => new TextEncoder().encode(text)
const decoder = new TextDecoder()

// Keep the original one-document ABI as an independent serialization oracle.
function original(bytes, index) {
  const api = new WebAssembly.Instance(module).exports
  const ptr = api.begin(index, 100000, 32)
  const rows = []
  for (let pos = 0; pos < bytes.length; pos += api.capacity()) {
    const part = bytes.subarray(pos, pos + api.capacity())
    new Uint8Array(api.memory.buffer, ptr, part.length).set(part)
    const len = api.feed(part.length, Number(pos + part.length === bytes.length))
    assert.ok(len >= 0)
    if (!len) continue
    const value = JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), len)))
    if (!index) return value
    rows.push(...value)
  }
  return rows
}

test('paged summaries preserve order, escaping and all step fields across page boundaries', async () => {
  const engine = await createEngine({ wasm: module })
  const context = { type: 'turn_context', payload: { cwd: '栈🌊'.repeat(1850), turn_id: 't' } }
  const data = encode(
    [
      context,
      ...Array.from({ length: 69 }, (_, i) => ({
        type: 'token_usage_record',
        timestamp: String(i),
        payload: { response_id: String(i), model: 'm"\\', usage: { total_tokens: i + 1 } }
      }))
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  )
  const actual = await engine.summarize(data)
  assert.equal(actual.tokenUsage.steps.length, 69)
  assert.deepEqual(actual, original(data, false))
  engine.dispose()
})
