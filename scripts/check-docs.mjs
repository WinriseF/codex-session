import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

// Run only the project's own fenced Node examples against the offline install.
export function checkDocs(root, cwd, paths, fixture) {
  const read = (file) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')
  mkdirSync(join(cwd, 'tests', 'fixtures'), { recursive: true })
  writeFileSync(join(cwd, 'tests', 'fixtures', 'usage.jsonl'), fixture)
  let runs = 0
  for (const file of paths) {
    if (!file.endsWith('.md')) continue
    const source = read(file)
    for (const [, href] of source.matchAll(/\]\(([^)]+)\)/g)) {
      if (href.startsWith('https://')) continue
      const [relative, anchor] = href.split('#')
      const target = relative ? posix.join(posix.dirname(file), relative) : file
      assert.ok(paths.has(target), file + ' links to missing ' + target)
      if (anchor) {
        const headings = Array.from(read(target).matchAll(/^#+ (.+)$/gm), (m) =>
          m[1].toLowerCase().replaceAll(' ', '-')
        )
        assert.ok(headings.includes(anchor), file + ' links to missing heading ' + href)
      }
    }
    if (!['README.md', 'README.zh-CN.md', 'docs/api.md', 'docs/guide.en.md'].includes(file)) continue
    for (const [, example] of source.matchAll(/^```js\n([\s\S]*?)^```$/gm)) {
      const output = execFileSync(process.execPath, ['--input-type=module'], {
        cwd,
        input: example,
        encoding: 'utf8',
        timeout: 15000
      })
      if (file.startsWith('README')) assert.equal(output.trim(), '150\n1')
      runs++
    }
  }
  assert.ok(runs >= 6)
  console.log('Verified packaged links and', runs, 'Node examples')
}
