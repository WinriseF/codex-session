// Grow a synthetic file in 64 KiB increments. Construct the input before
// timing and compare every returned field against a complete replay.
import assert from 'node:assert/strict'
import { createEngine, createSessionTail } from '@winrisef/codex-session'
import { block } from './benchmark.mjs'

const engine = await createEngine()
for (const mib of [1, 100]) {
  const part = new TextEncoder().encode(block(4096))
  const chunks = mib * 16
  const file = new Blob(Array(chunks).fill(part))
  const tail = await createSessionTail()
  try {
    const elapsed = { append: [], replay: [] }
    await tail.append(0, file.slice(0, (chunks - 6) * part.length))
    for (let i = 0; i < 6; i++) {
      const end = tail.bytesRead + part.length
      const prefix = file.slice(0, end)
      const suffix = file.slice(tail.bytesRead, end)
      const jobs = {
        append: () => tail.append(tail.bytesRead, suffix),
        replay: () => engine.summarize(prefix)
      }
      const results = {}
      for (const job of i % 2 ? ['append', 'replay'] : ['replay', 'append']) {
        const start = performance.now()
        results[job] = await jobs[job]()
        if (i) elapsed[job].push(+(performance.now() - start).toFixed(3))
      }
      assert.deepEqual(results.append, results.replay)
      assert.equal(tail.bytesRead, end)
    }
    for (const list of Object.values(elapsed)) list.sort((a, b) => a - b)
    console.log({ finalMiB: mib, stepBytes: part.length, ...elapsed })
  } finally {
    tail.dispose()
  }
}
engine.dispose()
