import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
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
execFileSync('cargo', args, {
  stdio: 'inherit',
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') }
})
mkdirSync('dist', { recursive: true })
const release = join(process.env.CARGO_TARGET_DIR || 'target', target, 'release')
copyFileSync(join(release, 'codex_session_wasm.wasm'), 'dist/session.wasm')
copyFileSync(join(release, 'codex_session_compression.wasm'), 'dist/zstd.wasm')
