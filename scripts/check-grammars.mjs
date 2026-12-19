// Parse only synthetic text. Never run any command in these test strings.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Language, Parser } from '../dist/audit/runtime.js'

const samples = {
  bash: [
    'cat <<EOF\nhello $name\nEOF\n',
    'for x in a b; do echo "$x"; done',
    '[[ -f a ]] && cat src/{a,b}.ts',
    'v=$(git log -1)'
  ],
  batch: [
    '@echo off\r\nsetlocal enabledelayedexpansion',
    'if exist "%TEMP%" (echo ok)',
    'for %%i in (*.ts) do echo %%i',
    'set /a n=1+2'
  ],
  pwsh: [
    "Get-Content -Path 'a''b.txt' | Select-Object -First 1",
    'foreach($x in 1..5){ Write-Output $x }',
    '$v = @{ name = "测试🌲" }',
    '$a = @(1, 2, 3)'
  ]
}

const cases = []
async function inspect(reference) {
  await Parser.init({ locateFile: () => resolve('dist/audit/web-tree-sitter.wasm') })
  const result = []
  for (const [name, examples] of Object.entries(samples)) {
    const file = reference
      ? 'node_modules/tree-sitter-' +
        name +
        '/tree-sitter-' +
        (name === 'pwsh' ? 'powershell' : name) +
        '.wasm'
      : 'dist/audit/tree-sitter-' + name + '.wasm'
    const parser = new Parser()
    parser.setLanguage(
      await Language.load(reference ? resolve(file) : gunzipSync(readFileSync(file + '.gz')))
    )
    try {
      for (const base of examples) {
        for (const suffix of [
          '',
          '\r\n',
          ' | ',
          ' "unterminated',
          ' && git status',
          ' # comment',
          ' > file.txt',
          ' 123',
          ' 中文🌲',
          ' ('
        ]) {
          cases.push([name, base + suffix])
          const tree = parser.parse(base + suffix)
          try {
            const pending = [tree.rootNode],
              nodes = []
            while (pending.length) {
              const node = pending.pop()
              nodes.push([
                node.type,
                node.startIndex,
                node.endIndex,
                node.childCount,
                node.isMissing,
                node.hasError
              ])
              pending.push(...node.children)
            }
            result.push(nodes)
          } finally {
            tree.delete()
          }
        }
      }
    } finally {
      parser.delete()
    }
  }
  return result
}

if (process.argv.includes('--reference')) {
  process.stdout.write(JSON.stringify(await inspect(true)))
} else {
  // The reference's unpaged lexer can exhaust V8 during optimizing compilation.
  const expected = JSON.parse(
    execFileSync(process.execPath, ['--liftoff-only', fileURLToPath(import.meta.url), '--reference'])
  )
  const actual = await inspect(false)
  for (const [i, tree] of actual.entries()) assert.deepEqual(tree, expected[i], 'grammar sample ' + i)
  assert.equal(actual.length, expected.length)
  console.log('Compared', actual.length, 'shell syntax trees against pinned upstream binaries')
  if (process.argv.includes('--native')) {
    const [trees, analyses] = JSON.parse(
      execFileSync(
        'cargo',
        [
          'run',
          '--quiet',
          '--release',
          '--locked',
          '-p',
          'codex-session-native',
          '--features',
          'shell',
          '--example',
          'grammars'
        ],
        { input: JSON.stringify(cases), encoding: 'utf8' }
      )
    )
    assert.deepEqual(trees, actual)
    const { analyzeShellProcesses } = await import('../dist/audit/index.js')
    const processes = cases.map(([dialect, command], i) => ({
      id: String(i),
      command,
      shellHint: { bash: 'bash', batch: 'cmd', pwsh: 'powershell' }[dialect]
    }))
    await analyzeShellProcesses(processes)
    const browser = JSON.parse(
      JSON.stringify(
        processes.map((p) => p.analysis),
        (_key, value) => (value === undefined ? null : value)
      )
    )
    assert.deepEqual(analyses, browser)
    console.log('Matched native syntax trees and command analyses', cases.length)
  }
}
