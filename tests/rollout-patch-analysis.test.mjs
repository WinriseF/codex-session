import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import { createPatchAnalyzer } from '../dist/audit/index.js'
const analyzeCodexPatch = await createPatchAnalyzer()
function patch(diff, operation = 'modify') {
  return { path: 'src/example.ts', operation, diff }
}
describe('Codex patch analysis', () => {
  it('使用 WASM 解析完整 unified diff', () => {
    const result = analyzeCodexPatch(
      patch('--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same')
    )
    assert.partialDeepStrictEqual(result, { mode: 'parsed', additions: 1, deletions: 1 })
  })
  it('为缺少文件头的 hunk 补齐路径', () => {
    const input = patch('@@ -4,2 +4,2 @@\n-old\n+new\n same')
    assert.equal(
      analyzeCodexPatch(input).normalizedPatch,
      '--- a/src/example.ts\n+++ b/src/example.ts\n@@ -4,2 +4,2 @@\n-old\n+new\n same'
    )
    assert.partialDeepStrictEqual(analyzeCodexPatch(input), { mode: 'parsed', additions: 1, deletions: 1 })
  })
  it('为纯新增片段构造可解析 hunk', () => {
    const result = analyzeCodexPatch(patch('+const value = 1\n+export { value }', 'create'))
    assert.partialDeepStrictEqual(result, { mode: 'parsed', additions: 2, deletions: 0 })
    assert.ok(result.normalizedPatch.includes('@@ -0,0 +1,2 @@'))
  })
  it('为纯删除片段构造可解析 hunk', () => {
    const result = analyzeCodexPatch(patch('-const value = 1\n-export { value }', 'delete'))
    assert.partialDeepStrictEqual(result, { mode: 'parsed', additions: 0, deletions: 2 })
    assert.ok(result.normalizedPatch.includes('@@ -1,2 +0,0 @@'))
  })
  it('无法恢复 hunk 时只统计明确的增删行', () => {
    const result = analyzeCodexPatch(patch('-old\n+new\n context'))
    assert.partialDeepStrictEqual(result, { mode: 'fragment', additions: 1, deletions: 1 })
    assert.equal(result.normalizedPatch, undefined)
  })
  it('不会把内容中的连续加减号误认为文件头', () => {
    const result = analyzeCodexPatch(patch('+++not-a-header\n---not-a-header'))
    assert.partialDeepStrictEqual(result, { mode: 'fragment', additions: 1, deletions: 1 })
  })
  it('没有差异文本时标记为 missing', () => {
    assert.partialDeepStrictEqual(analyzeCodexPatch(patch(undefined)), {
      mode: 'missing',
      additions: 0,
      deletions: 0
    })
  })
})
