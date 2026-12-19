// Keep platform-specific options in src/. The generated declarations derive
// only from models used by the SDK, without a runtime module or a WASM import.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { format, resolveConfig } from 'prettier'

const declarations = execFileSync(
  'cargo',
  [
    'run',
    '--locked',
    '--quiet',
    '-p',
    'codex-session-core',
    '--features',
    'bindings',
    '--example',
    'contracts'
  ],
  { encoding: 'utf8' }
)
const file = 'contracts.d.ts'
const bindings = await format('// Generated from Rust models by npm run build:contracts.\n' + declarations, {
  ...(await resolveConfig(file)),
  filepath: file
})
for (const dir of ['target/contracts', 'dist']) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(dir + '/' + file, bindings)
}
