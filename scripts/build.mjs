import { buildPowerShell } from './build-powershell.mjs'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const target = 'wasm32-unknown-unknown'
const args = [
  'build',
  '--locked',
  '--release',
  '--target',
  target,
  '-p',
  'codex-session-wasm',
  '-p',
  'codex-session-compression'
]
// Rust panic locations survive symbol stripping. Keep machine-specific paths
// out of the shipped binary, including Cargo's dependency cache.
const cargoHome = resolve(process.env.CARGO_HOME || join(homedir(), '.cargo'))
// This command passes --target, so the feature applies only to Wasm.
const flags = [
  process.env.CODEX_SESSION_SIMD === '0' ? '-Ctarget-feature=-simd128' : '-Ctarget-feature=+simd128',
  process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS?.trim().split(/\s+/).join('\x1f'),
  '--remap-path-prefix=' + homedir() + '=home',
  '--remap-path-prefix=' + cargoHome + '=cargo',
  '--remap-path-prefix=' + process.cwd() + '=workspace'
].filter(Boolean)
// Apple ar cannot index the WebAssembly objects produced by clang.
// Use rustup's matching LLVM tools unless a cross-archiver was supplied.
const rustc = (...args) => execFileSync('rustc', args, { encoding: 'utf8' }).trim()
const host = rustc('-vV').match(/^host: (.+)$/m)[1]
const archiver = join(
  rustc('--print', 'sysroot'),
  'lib',
  'rustlib',
  host,
  'bin',
  process.platform === 'win32' ? 'llvm-ar.exe' : 'llvm-ar'
)
execFileSync('cargo', args, {
  stdio: 'inherit',
  env: {
    CC_wasm32_unknown_unknown: 'clang',
    AR_wasm32_unknown_unknown: archiver,
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f')
  }
})
mkdirSync('dist', { recursive: true })
const release = join(process.env.CARGO_TARGET_DIR || 'target', target, 'release')
copyFileSync(join(release, 'codex_session_wasm.wasm'), 'dist/session.wasm')
copyFileSync(join(release, 'codex_session_compression.wasm'), 'dist/zstd.wasm')
// Only the optional timeline decoder imports this ESM asset.
copyFileSync('node_modules/acorn/dist/acorn.mjs', 'dist/acorn.js')

mkdirSync('dist/audit', { recursive: true })
for (const [input, output] of [
  ['web-tree-sitter/web-tree-sitter.js', 'runtime.js'],
  ['web-tree-sitter/web-tree-sitter.wasm', 'web-tree-sitter.wasm'],
  ['tree-sitter-bash/tree-sitter-bash.wasm', 'tree-sitter-bash.wasm'],
  ['tree-sitter-batch/tree-sitter-batch.wasm', 'tree-sitter-batch.wasm']
])
  copyFileSync(join('node_modules', input), join('dist/audit', output))

// The package contains no source maps or development paths.
const runtime = 'dist/audit/runtime.js'
writeFileSync(runtime, readFileSync(runtime, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/m, ''))
buildPowerShell(rustc('--print', 'sysroot'), host)
