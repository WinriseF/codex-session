import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import {
  commandSignature,
  commandSubcommand,
  commandSummary,
  isAuditCommand,
  normalizeCommandName,
  tokenizeCommand
} from '../dist/audit/index.js'
describe('command semantics', () => {
  it('保留引号参数并提取 Git 子命令', () => {
    const tokens = tokenizeCommand('git diff -- "src/file with space.ts"', 'powershell')
    assert.deepEqual(
      tokens.map((token) => token.value),
      ['git', 'diff', '--', 'src/file with space.ts']
    )
    assert.equal(commandSubcommand('git', tokens, 0), 'diff')
    assert.equal(commandSummary('git', 'diff'), '查看代码差异')
  })
  it('归一化可执行文件路径和扩展名', () => {
    assert.equal(normalizeCommandName('"C:\\Program Files\\Git\\bin\\git.exe"'), 'git')
  })
  it('只把用户关心的实际执行命令纳入审计', () => {
    for (const [normalizedName, category] of [
      ['git', 'git'],
      ['docker', 'docker'],
      ['pnpm', 'package'],
      ['cargo', 'build'],
      ['node', 'runtime']
    ])
      assert.equal(isAuditCommand({ normalizedName, category }), true)
    for (const [normalizedName, category] of [
      ['rg', 'search'],
      ['get-content', 'file'],
      ['ls', 'file'],
      ['write-output', 'system']
    ])
      assert.equal(isAuditCommand({ normalizedName, category }), false)
  })
  it('生成用于频次统计的稳定命令签名', () => {
    assert.equal(commandSignature({ normalizedName: 'pnpm', subcommand: 'run build' }), 'pnpm run build')
  })
})
