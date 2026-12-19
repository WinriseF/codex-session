import { buildGrammars } from './build-grammars.mjs'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const target = 'wasm32-unknown-unknown'
// Rust panic locations survive symbol stripping. Keep machine-specific paths
// out of the shipped binary, including Cargo's dependency cache.
const cargoHome = resolve(process.env.CARGO_HOME || join(homedir(), '.cargo'))
// This command passes --target, so the feature applies only to Wasm.
const flags = (extraFlags) =>
  [
    process.env.CODEX_SESSION_SIMD === '0' ? '-Ctarget-feature=-simd128' : '-Ctarget-feature=+simd128',
    ...extraFlags,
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
function build(packages, extraFlags = []) {
  const args = ['build', '--locked', '--release', '--target', target]
  for (const name of packages) args.push('-p', name)
  execFileSync('cargo', args, {
    stdio: 'inherit',
    env: {
      CC_wasm32_unknown_unknown: 'clang',
      AR_wasm32_unknown_unknown: archiver,
      ...process.env,
      CARGO_ENCODED_RUSTFLAGS: flags(extraFlags).join('\x1f')
    }
  })
}

// Apply the inlining budget to the core and its dependencies only.
// Image encoding is faster with the release profile's default inlining.
build(['codex-session-wasm'], ['-Clink-arg=--compress-relocations', '-Cllvm-args=-inline-threshold=100'])
build(['codex-session-compression', 'codex-session-images'])

mkdirSync('dist', { recursive: true })
// Remove retired generated modules when building over an older checkout.
for (const suffix of ['.js', '.d.ts']) rmSync('dist/tool-handles' + suffix, { force: true })
for (const name of [
  'adapt',
  'activity-analysis',
  'file-evidence',
  'images',
  'process-tracker',
  'archive/preview',
  'archive/catalog',
  'tool-record',
  'stream',
  'trajectory'
]) {
  for (const suffix of ['.js', '.d.ts']) rmSync(join('dist/audit', name + suffix), { force: true })
}
const release = join(process.env.CARGO_TARGET_DIR || 'target', target, 'release')
copyFileSync(join(release, 'codex_session_wasm.wasm'), 'dist/session.wasm')
copyFileSync(join(release, 'codex_session_compression.wasm'), 'dist/zstd.wasm')
copyFileSync(join(release, 'codex_session_images.wasm'), 'dist/images.wasm')
// Only the optional timeline decoder imports this ESM asset.
copyFileSync('node_modules/acorn/dist/acorn.mjs', 'dist/acorn.js')

mkdirSync('dist/audit', { recursive: true })
copyFileSync('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'dist/audit/web-tree-sitter.wasm')
copyFileSync('node_modules/web-tree-sitter/web-tree-sitter.js', 'dist/audit/runtime.js')

// The package contains no source maps or development paths.
const runtime = 'dist/audit/runtime.js'
writeFileSync(runtime, readFileSync(runtime, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/m, ''))
buildGrammars(rustc('--print', 'sysroot'), host)
