import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const target = 'wasm32-unknown-unknown'
const args = ['build', '--locked', '--release', '--target', target, '-p', 'codex-session-wasm']
execFileSync('cargo', args, { stdio: 'inherit' })
mkdirSync('dist', { recursive: true })
copyFileSync(
  join(process.env.CARGO_TARGET_DIR || 'target', target, 'release', 'codex_session_wasm.wasm'),
  'dist/session.wasm'
)
