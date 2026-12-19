import { it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  archiveEvents,
  archiveSelection,
  category,
  choose,
  editArchive,
  mediaRemoved,
  rules
} from '@winrisef/codex-session/analytics'
import { compareMedia, defaults, prepare, scanSessionCompression } from '@winrisef/codex-session/audit'

it('the standalone editor and collection projections work with no WebAssembly or network', () => {
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict'
    globalThis.WebAssembly = undefined
    globalThis.fetch = () => { throw new Error('network') }
    const api = await import('@winrisef/codex-session/analytics')
    const plan = new Map()
    api.choose(plan, {sequence: 1}, 'record', true)
    assert.deepEqual(plan.get(1), ['record'])
    assert.equal(api.category({kind: 'tool-result'}), 'tools')
    assert.equal(api.usageBreakdown(new Map(), [], {}).total.tokens, 0)
    assert.equal(api.summarizePerformance([]).turnCount, 0)
  `
  ])
})

it('every rule pair has a deterministic priority and attachment selection', async () => {
  const drops = new Set([
    'record',
    'conversation-user',
    'conversation-assistant',
    'conversation-tools',
    'reasoning',
    'runtime-snapshots',
    'duplicate-records'
  ])
  const row = { sequence: 1, media: [{ history: false }, { history: true }], actions: Object.keys(rules) }
  const scan = await scanSessionCompression(new File(['{"type":"session_meta","payload":{}}\n'], 'a.jsonl'))
  assert.deepEqual(
    scan.rules.map((r) => r.id),
    row.actions
  )
  for (const first of row.actions)
    for (const second of row.actions) {
      const plan = new Map()
      choose(plan, row, first, true)
      choose(plan, row, second, true)
      const expected = drops.has(first) || drops.has(second) || first === second ? [second] : [first, second]
      assert.deepEqual(plan.get(1), expected)
      for (const retained of [[], [0], [1], [0, 1]]) {
        const removed = row.media.map((item, i) =>
          expected.some(
            (rule) =>
              drops.has(rule) ||
              (rule === 'compaction-history' && item.history) ||
              (rule === 'inline-media' && !retained.includes(i))
          )
        )
        assert.deepEqual(mediaRemoved(row, plan.get(1), retained), removed)
        const summary = archiveSelection([row], { plan, keep: new Map([[1, retained]]) })
        assert.deepEqual(summary, { sensitive: 1, mediaCount: removed.filter(Boolean).length })
      }
    }
})

it('retaining an attachment inside or outside history agrees with the bytes written', async () => {
  const images = ['A', 'B', 'C'].map((c) => 'data:image/png;base64,' + c.repeat(1024))
  const payload = {
    image_url: images[0],
    replacement_history: images.slice(1).map((image_url) => ({ image_url }))
  }
  const file = new File([JSON.stringify({ type: 'compacted', payload })], 'mixed.jsonl')
  const scan = await scanSessionCompression(file)
  const rows = scan.rows
  assert.deepEqual(
    rows[0].media.map((m) => m.history),
    [false, true, true]
  )
  for (const rule of ['record', 'compaction-history', 'inline-media']) {
    const initial = { plan: new Map([[1, [rule]]]), keep: new Map() }
    for (let index = 0; index < images.length; index++) {
      const edits = editArchive(initial, rows, { preserve: true, index })
      const removed = mediaRemoved(rows[0], edits.plan.get(1) ?? [], edits.keep.get(1))
      const cache = new Map()
      const { blob } = await prepare(file, scan, { ...edits, options: defaults }, cache)
      const output = await blob.text()
      assert.deepEqual(
        images.map((m) => !output.includes(m)),
        removed
      )
      const result = await compareMedia(file, rows, edits, cache, new AbortController().signal)
      assert.equal(+result.after, images.length - archiveSelection(rows, edits).mediaCount)
      assert.deepEqual(initial, { plan: new Map([[1, [rule]]]), keep: new Map() })
    }
  }
})

it('raw and grouped archive events retain physical refs, shared results, continuations and mirrors', () => {
  const rows = ['tool-call', 'tool-result', 'tool-call', 'user', 'user', 'invalid'].map((kind, i) => ({
    id: 'r' + i,
    line: i * 2 + 1,
    ref: { line: i * 2 + 1 },
    media: [],
    label: kind,
    kind,
    turn: 1
  }))
  rows[4].mirrorOf = 4
  const first = { id: 'a' }
  const trace = [
    { kind: 'tool', tool: first, refs: [rows[0].ref, rows[1].ref], preview: 'start' },
    { kind: 'subtool', tool: { id: 'b' }, refs: [rows[0].ref, rows[1].ref], preview: 'nested' },
    { kind: 'tool', tool: { id: 'c', continuationTargetId: 'b' }, refs: [rows[2].ref], preview: 'next' }
  ]
  const grouped = archiveEvents(rows, trace, false)
  assert.deepEqual(
    grouped.map((e) => e.parentId),
    [undefined, 'r0', 'r0', undefined, 'r3', undefined]
  )
  assert.equal(grouped[0].tool, first)
  assert.equal(grouped[2].kind, 'subtool')
  assert.deepEqual(rows.map(category), ['other', 'tools', 'other', 'chat', 'chat', 'other'])
  const raw = archiveEvents(rows, trace, true)
  assert.deepEqual(
    raw.map((e) => e.kind),
    ['tool', 'result', 'tool', 'user', 'user', 'error']
  )
  assert.ok(raw.every((e, i) => !e.parentId && !e.tool && e.refs[0] === rows[i].ref))
})

it('large edits stream a row without calling arrayBuffer on the whole image', async () => {
  const first = 'data:image/png;base64,' + 'A'.repeat(131072)
  const second = 'data:image/webp;base64,' + 'B'.repeat(131072)
  const line = JSON.stringify({
    type: 'compacted',
    payload: { message: '跨页🌲', replacement_history: [{ image_url: first }, { image_url: second }] }
  })
  const file = new File([line], 'media.jsonl')
  const scan = structuredClone(await scanSessionCompression(file))
  const slice = file.slice.bind(file)
  let streamed = false
  file.slice = (...args) => {
    const blob = slice(...args)
    if (blob.size === file.size) {
      const stream = blob.stream.bind(blob)
      blob.stream = () => {
        streamed = true
        return stream()
      }
      blob.arrayBuffer = () => {
        throw Error('full image read')
      }
    }
    return blob
  }
  const edits = { plan: new Map([[1, ['inline-media']]]), keep: new Map([[1, [1]]]), options: defaults }
  const { blob, report } = await prepare(file, scan, edits)
  assert.ok(streamed)
  assert.equal(report.outputBytes, blob.size)
  const value = JSON.parse((await blob.text()).split('\n').at(-1))
  assert.equal(value.payload.message, '跨页🌲')
  assert.match(value.payload.replacement_history[0].image_url, /裁剪/)
  assert.equal(value.payload.replacement_history[1].image_url, second)
})

it('repeated actions count once and an out-of-range media choice never drops another attachment', async () => {
  const record = {
    type: 'compacted',
    payload: { replacement_history: [{ image_url: 'data:image/png;base64,QUJD' }] }
  }
  const file = new File([JSON.stringify(record)], 'apply.jsonl')
  const scan = await scanSessionCompression(file)
  const plan = new Map([[1, ['inline-media', 'inline-media']]])
  const keep = new Map()
  const cache = new Map()
  const { report, blob } = await prepare(file, scan, { plan, keep, options: defaults }, cache)
  assert.equal(report.rules[0].affectedRecords, 1)
  assert.equal(JSON.parse((await blob.text()).split('\n')[0]).payload.selections[0].records, 1)
  const previous = [...cache]
  for (const index of [1, -1, NaN, 0.5]) {
    keep.set(1, [index])
    await assert.rejects(prepare(file, scan, { plan, keep, options: defaults }, cache), RangeError)
    assert.deepEqual([...cache], previous)
  }
  keep.set(1, [0])
  const protectedResult = await prepare(file, scan, { plan, keep, options: defaults }, cache)
  assert.equal(protectedResult.blob, file)
})
