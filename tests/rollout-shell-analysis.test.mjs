import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import { analyzeShellProcesses } from '../dist/audit/index.js'
function process(command, shellHint) {
  return {
    id: `process-${command}`,
    sequence: 1,
    command,
    shellHint,
    status: 'completed',
    continuationCallIds: [],
    sourceRefs: []
  }
}
describe('analyzeShellProcesses', () => {
  it('解析 PowerShell 循环、Docker 包装器和内层 Bash', async () => {
    const item = process(
      '$files=@("a","b"); foreach($file in $files){ git diff -- "$file" }; docker compose exec app sh -lc "git status"',
      'powershell'
    )
    await analyzeShellProcesses([item])
    assert.deepEqual(
      item.analysis?.commands.map((command) => [command.category, command.subcommand]),
      [
        ['git', 'diff'],
        ['docker', 'compose exec'],
        ['git', 'status']
      ]
    )
    assert.partialDeepStrictEqual(item.analysis?.commands[0], { inLoop: true, confidence: 'confirmed' })
    assert.partialDeepStrictEqual(item.analysis?.commands[2], { depth: 1, confidence: 'confirmed' })
  })
  it('对语法包未覆盖的合法参数使用已确认回退', async () => {
    const item = process('git diff -- src/a.ts src/b.ts src/c.ts', 'powershell')
    await analyzeShellProcesses([item])
    assert.partialDeepStrictEqual(item.analysis?.commands, [
      { category: 'git', subcommand: 'diff', confidence: 'confirmed' }
    ])
  })
  it('未闭合字符串只保留引号前可证明的命令', async () => {
    const item = process('rg -n "unterminated; git status', 'powershell')
    await analyzeShellProcesses([item])
    assert.equal(item.analysis?.structuralIssue, '字符串引号未闭合')
    assert.deepEqual(
      item.analysis?.commands.map((command) => command.normalizedName),
      ['rg']
    )
    assert.equal(item.analysis?.commands[0].confidence, 'partial')
  })
  it('保守回退不会把普通参数误认成 Git 命令', async () => {
    const item = process('echo git status; rg -n "unterminated', 'powershell')
    await analyzeShellProcesses([item])
    assert.deepEqual(
      item.analysis?.commands.map((command) => command.normalizedName),
      ['rg']
    )
  })
  it('直接 argv 中的 Shell 元字符仍属于同一个参数', async () => {
    const item = process('git commit -m "fix; docker ps"')
    item.argv = ['git', 'commit', '-m', 'fix; docker ps']
    item.executionMode = 'argv'
    await analyzeShellProcesses([item])
    assert.deepEqual(
      item.analysis?.commands.map((command) => [command.category, command.subcommand]),
      [['git', 'commit']]
    )
  })
  it('按显式提示解析 Bash 和 CMD', async () => {
    const bash = process('git status && docker ps', 'bash')
    const cmd = process('git status & docker ps', 'cmd')
    await analyzeShellProcesses([bash, cmd])
    assert.deepEqual(
      bash.analysis?.commands.map((command) => command.category),
      ['git', 'docker']
    )
    assert.deepEqual(
      cmd.analysis?.commands.map((command) => command.category),
      ['git', 'docker']
    )
  })
})

describe('Shell grammar adapter', () => {
  it('keeps UTF-16 ranges, nested order and shared pipeline context on cache reuse', async () => {
    const text = 'echo 🧩; if true; then bash -c "git status; docker ps" | rg status; fi'
    const first = process(text, 'bash')
    const second = { ...first, id: 'another' }
    await analyzeShellProcesses([first, second])
    for (const p of [first, second]) {
      const [, , shell, git, docker, rg] = p.analysis.commands
      assert.equal(text.slice(shell.start, shell.end), shell.raw)
      assert.equal(shell.start, text.indexOf('bash'))
      assert.equal(shell.id, p.id + ':command:2')
      assert.equal(git.summary, '查看工作区状态')
      assert.equal(docker.summary, '查看容器状态')
      assert.equal(git.parentId, shell.id)
      assert.equal(docker.parentId, shell.id)
      assert.equal(rg.parentId, undefined)
      for (const c of [shell, git, docker, rg]) {
        assert.equal(c.conditional, true)
        assert.equal(c.inPipeline, true)
      }
    }
  })
  it('keeps quoted dialect hints opaque and detects multiline CMD syntax', async () => {
    const rows = [
      process('echo "Get-Item"'),
      process('echo\noff'),
      process('cat src/{a,b}.ts'),
      process('Get-Item file')
    ]
    await analyzeShellProcesses(rows)
    assert.deepEqual(
      rows.map((r) => r.analysis.dialect),
      ['generic', 'cmd', 'bash', 'powershell']
    )
  })
  it('isolates a failed parser from later analyses and preserves direct argv', async () => {
    const simple = process('git status', 'bash')
    const multi = process('git status; docker ps', 'bash')
    const direct = {
      ...process('sh -c "git status"'),
      executionMode: 'argv',
      argv: ['sh', '-c', 'git status']
    }
    await analyzeShellProcesses([simple, multi, direct], new URL('./missing/', import.meta.url).href)
    assert.equal(simple.analysis.status, 'partial')
    assert.equal(multi.analysis.status, 'opaque')
    assert.equal(direct.analysis.status, 'partial')
    assert.deepEqual(
      direct.analysis.commands.map((c) => c.name),
      ['sh']
    )
    await analyzeShellProcesses([multi])
    assert.equal(multi.analysis.status, 'complete')
  })
})
