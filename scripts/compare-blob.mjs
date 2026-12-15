// Run each disk-backed Blob in a separate process so maxRSS is independent.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, openAsBlob, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createEngine } from '../dist/index.js'
import { block } from './benchmark.mjs'

const [bundle, mode, path] = process.argv.slice(2)
if (!bundle) throw Error('Pass a trusted local baseline module. See docs/validation.md.')
if (mode) {
  const old = await import(pathToFileURL(bundle))
  const engine = await createEngine()
  const blob = await openAsBlob(path)
  global.gc()
  const before = process.resourceUsage().maxRSS
  const t = performance.now()
  let s
  if (mode === 'sdk') s = await engine.summarize(blob)
  else {
    const { records, lineCount } = await old.readJsonlFile(
      blob,
      undefined,
      undefined,
      old.projectSummaryRecord
    )
    s = old.parseCodexSessionSummary(
      'test',
      undefined,
      { name: 'synthetic.jsonl', size: blob.size, lineCount, lastModified: 0 },
      records
    )
  }
  const ms = performance.now() - t
  assert.equal(s.tokenUsage.total.total, 1)
  assert.equal(s.source?.recordCount ?? s.recordCount, 17)
  const peak = process.resourceUsage().maxRSS
  console.log(JSON.stringify({ ms, peakMiB: peak / 1024, growthMiB: (peak - before) / 1024 }))
  engine.dispose()
} else {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-blob-'))
  const target = join(dir, 'synthetic.jsonl')
  const chunk = Buffer.alloc(65536, 65)
  try {
    for (const mib of [1, 16, 64, 200]) {
      const fd = openSync(target, 'w')
      try {
        writeFileSync(
          fd,
          block(4096) +
            '{"type":"compacted","payload":{"replacement_history":[{"image_url":"data:image/png;base64,'
        )
        for (let i = 0; i < mib * 16; i++) writeFileSync(fd, chunk)
        writeFileSync(fd, '"}]}}\n')
      } finally {
        closeSync(fd)
      }
      const results = { js: [], sdk: [] }
      for (let i = 0; i < 6; i++) {
        for (const key of i % 2 ? ['sdk', 'js'] : ['js', 'sdk']) {
          const data = execFileSync(process.execPath, ['--expose-gc', process.argv[1], bundle, key, target])
          if (i) results[key].push(JSON.parse(data))
        }
      }
      console.log(
        mib,
        JSON.stringify(results, (_, v) => (typeof v === 'number' ? +v.toFixed(2) : v))
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
