import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import { call, detail, patch } from './rollout-helpers.mjs'
function shell(cmd, shell = 'bash') {
  return call(cmd, 'exec_command', { cmd, shell })
}
async function auditFiles(...records) {
  return (await detail(records, true)).fileAudit
}
describe('file evidence', async () => {
  it('把一条 Shell 读取命令中的花括号列表拆为独立文件，操作次数不变', async () => {
    const audit = await auditFiles(
      { type: 'turn_context', payload: { cwd: '/repo' } },
      shell(
        'cat src/{activity-waterfall,activity-view,session-detail}.tsx; sed -n "1,20p" src/{session-detail.tsx,trajectory/trajectory-view.tsx}'
      )
    )
    assert.equal(audit.readOperations, 2)
    assert.deepEqual(
      audit.reads.map((r) => [r.path, r.count]),
      [
        ['/repo/src/activity-view.tsx', 1],
        ['/repo/src/activity-waterfall.tsx', 1],
        ['/repo/src/session-detail.tsx', 2],
        ['/repo/src/trajectory/trajectory-view.tsx', 1]
      ]
    )
  })
  it('多组花括号做有界展开，保留引号、转义、直接参数和 PowerShell 的字面量', async () => {
    const audit = await auditFiles(
      shell('cat src/{a,b}.{js,ts}'),
      shell("cat 'src/{x,y}.ts' src/\\{u,v\\}.ts"),
      shell('cat src/' + '{a,b}'.repeat(12) + '.ts'),
      {
        type: 'response_item',
        payload: {
          type: 'local_shell_call',
          call_id: 'local',
          action: { type: 'exec', command: ['cat', 'src/{argv,only}.ts'] }
        }
      },
      shell("Get-Content -LiteralPath 'src/{ps,only}.ts'", 'pwsh')
    )
    assert.deepEqual(audit.reads.map((r) => r.path).sort(), [
      'src/a.js',
      'src/a.ts',
      'src/b.js',
      'src/b.ts',
      'src/{argv,only}.ts',
      'src/{ps,only}.ts',
      'src/{u,v}.ts',
      'src/{x,y}.ts'
    ])
  })
  it('只把成功 patch_apply_end 的文件计入修改', async () => {
    const result = await auditFiles(
      patch({ 'C:\\Demo\\a.ts': { type: 'add', unified_diff: '+x' } }),
      patch({ 'C:\\Demo\\rejected.ts': { type: 'update', unified_diff: '+bad' } }, false)
    )
    assert.equal(result.changes.length, 1)
    assert.partialDeepStrictEqual(result.changes[0], { path: 'C:/Demo/a.ts', additions: 1 })
    assert.equal(result.patchAttempts, 2)
    assert.equal(result.failedPatchAttempts, 1)
  })
  it('搜索命令只计搜索操作，不读取搜索输出中的路径', async () => {
    const result = await auditFiles(shell('rg -n TODO src; Get-Content -LiteralPath src/a.ts', 'pwsh'))
    assert.equal(result.searchOperations, 1)
    assert.equal(result.readOperations, 1)
    assert.deepEqual(
      result.reads.map((file) => file.path),
      ['src/a.ts']
    )
  })
  it('明确读取工具保留状态并按路径合并', async () => {
    const result = await auditFiles(
      ...['completed', 'failed'].flatMap((status) => [
        call(status, 'read_file', { path: 'src/a.ts' }),
        {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: status, output: { status } }
        }
      ])
    )
    const file = result.reads[0]
    assert.partialDeepStrictEqual(file, { path: 'src/a.ts', count: 2 })
    assert.deepEqual(
      file.occurrences.map((item) => item.status),
      ['completed', 'failed']
    )
  })
})

it('按明确的文件操作数统计 nl，跳过行号格式、选项值、输出重定向和管道输入', async () => {
  const audit = await auditFiles(
    { type: 'turn_context', payload: { cwd: '/work' } },
    shell("nl -ba src/demo.rs | sed -n '1,8p'"),
    shell("nl -s 'not-a-file.txt' -w 8 -b a -i 2 -v 10 -- src/a.rs src/b.rs"),
    shell("nl --number-separator option.txt --body-numbering=a 'src/demo.rs' > output.txt"),
    shell('cat src/c.rs | nl -ba | head -n 4'),
    shell('nl -ba -'),
    shell('nl --unknown value.txt'),
    shell('nl -ba "$DYNAMIC"')
  )
  assert.deepEqual(
    audit.reads.map((r) => [r.path, r.count]),
    [
      ['/work/src/a.rs', 1],
      ['/work/src/b.rs', 1],
      ['/work/src/c.rs', 1],
      ['/work/src/demo.rs', 2]
    ]
  )
  assert.equal(audit.readOperations, 4)
})

const generic = (cmd) => call(cmd, 'exec_command', { cmd })
it('区分 cat 编号选项、head 与 tail 的取值选项和重定向目标', async () => {
  const audit = await auditFiles(
    { type: 'turn_context', payload: { cwd: '/repo' } },
    generic('cat -n src/a.txt > build/out.txt'),
    generic("cat src/a.txt 2> 'build/error log.txt'"),
    generic('head -n 8 src/b.txt >> build/append.txt'),
    generic('tail -c 12 src/b.txt 2>&1'),
    generic("sed -n '1,2p' src/c.txt>build/compact.txt"),
    generic('nl -ba src/c.txt &>build/all.txt'),
    generic('cat >build/out.txt'),
    generic("sed 2>log.txt -- 's/a/b/' src/d.txt"),
    generic('cat -- -leading.txt')
  )
  assert.deepEqual(audit.reads.map((f) => [f.path, f.count]).sort(), [
    ['/repo/-leading.txt', 1],
    ['/repo/src/a.txt', 2],
    ['/repo/src/b.txt', 2],
    ['/repo/src/c.txt', 2],
    ['/repo/src/d.txt', 1]
  ])
  assert.equal(audit.readOperations, 8)
})
it('保留引号、转义和直接 argv 内的重定向字符，仅解析真正的 Shell 语法', async () => {
  const audit = await auditFiles(
    generic("cat 'src/a>b.txt' > 'out one.txt'"),
    generic('cat src/c\\>d.txt 2>err.txt'),
    generic("nl -ba 'src/e>f.txt'"),
    generic('cat <src/g.txt >> result.txt'),
    {
      type: 'response_item',
      payload: {
        type: 'local_shell_call',
        call_id: 'argv',
        action: { type: 'exec', command: ['cat', 'src/h>i.txt'] }
      }
    },
    {
      type: 'response_item',
      payload: {
        type: 'local_shell_call',
        call_id: 'nested',
        action: { type: 'exec', command: ['bash', '-lc', 'cat src/j.txt > out.txt'] }
      }
    }
  )
  assert.deepEqual(audit.reads.map((f) => f.path).sort(), [
    'src/a>b.txt',
    'src/c>d.txt',
    'src/e>f.txt',
    'src/h>i.txt',
    'src/j.txt'
  ])
})
