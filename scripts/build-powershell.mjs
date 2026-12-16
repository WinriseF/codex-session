// The npm prebuilt grammar can exhaust V8's optimizing compiler during
// tier-up. Use the matching release's generated C lexer with size optimization.
// Work on a private copy. Never change installed dependency sources.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
export function buildPowerShell(sysroot, host) {
  const dir = join('target', 'pwsh')
  const source = join('node_modules', 'tree-sitter-pwsh', 'src')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'stdlib.h'), '#include <stddef.h>\n')
  const parser = readFileSync(join(source, 'parser.c'), 'utf8')
  if (!parser.includes('#pragma clang optimize off'))
    throw Error('Review PowerShell grammar optimization flags')
  writeFileSync(join(dir, 'parser.c'), parser.replace('#pragma clang optimize off', ''))
  const objects = ['parser', 'scanner'].map((unit) => {
    const obj = join(dir, unit + '.o')
    execFileSync(
      process.env.CC_wasm32_unknown_unknown ?? 'clang',
      [
        '--target=wasm32-unknown-unknown',
        '-ffreestanding',
        '-Oz',
        '-fPIC',
        '-fvisibility=hidden',
        '-I' + dir,
        '-I' + source,
        '-c',
        join(unit === 'parser' ? dir : source, unit + '.c'),
        '-o',
        obj
      ],
      { stdio: 'inherit' }
    )
    return obj
  })
  const lld = join(
    sysroot,
    'lib',
    'rustlib',
    host,
    'bin',
    process.platform === 'win32' ? 'rust-lld.exe' : 'rust-lld'
  )
  execFileSync(
    lld,
    [
      '-flavor',
      'wasm',
      '--shared',
      '--no-entry',
      '--experimental-pic',
      '--strip-all',
      '--export=tree_sitter_powershell',
      ...objects,
      '-o',
      'dist/audit/tree-sitter-pwsh.wasm'
    ],
    { stdio: 'inherit' }
  )
}
