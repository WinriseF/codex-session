// Compare two installed tarballs, always against the published 0.3.0 RC.
// No registry access or personal inputs are needed for the API checks.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const baseline = '0.3.0-rc.1'
const integrity =
  'sha512-mbR73KWZ6+BCVwmC+vYfM0a5Rx7La1jC5YBx/cnsVttdp4NbEezOANzwYjV8IM0hreZZbSDMaoEmX8AUWnFkjg=='
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const [prior, current, directory] = process.argv.slice(2)
if (!prior || !current)
  throw Error('Pass the RC tarball, the new SDK tarball and optionally a rollout directory')

function install(root, name, file, version) {
  const data = readFileSync(file)
  if (name === 'before')
    assert.equal(
      'sha512-' + createHash('sha512').update(data).digest('base64'),
      integrity,
      'Unexpected release baseline'
    )
  const cwd = join(root, name)
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'package.json'), '{"private":true,"type":"module"}')
  // Install the same bytes that were checked, even if a tarball is replaced.
  writeFileSync(join(cwd, 'sdk.tgz'), data)
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', './sdk.tgz'], {
    cwd
  })
  const pkg = join(cwd, 'node_modules', manifest.name)
  const meta = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  assert.equal(meta.version, version)
  assert.deepEqual(meta.exports, manifest.exports)
  return join(pkg, 'dist')
}

function run(script, args, env = {}) {
  execFileSync(process.execPath, [join('scripts', script), ...args], {
    stdio: 'inherit',
    env: { ...process.env, ...env }
  })
}

async function verify(root) {
  const builds = [install(root, 'before', prior, baseline), install(root, 'after', current, manifest.version)]
  console.log('build 0', baseline, 'build 1', manifest.version)
  run('check-contracts.mjs', [...builds, '--exact'])
  for (const [key, spec] of Object.entries(manifest.exports)) {
    if (typeof spec === 'string') continue
    const modules = await Promise.all(
      builds.map((dir) => import(pathToFileURL(resolve(dir, '..', spec.default))))
    )
    const [before, after] = modules.map((api) => Object.keys(api).map((k) => [k, typeof api[k]]))
    assert.deepEqual(after, before, key + ' runtime exports')
    console.log(key, before.length, 'runtime exports')
  }
  if (!directory) return
  run('bench-real.mjs', [directory, ...builds], {
    CODEX_SESSION_BENCH_MODES: 'blob-import,blob-detail,files,query,ranking'
  })
  for (const mode of ['--bench-folder', '--bench-detail'])
    run('check-worker-real.mjs', [directory, mode, ...builds], { CODEX_SESSION_RENDERER_RSS: '1' })
}

mkdirSync('target', { recursive: true })
const root = mkdtempSync(resolve('target', 'release-'))
try {
  await verify(root)
} catch (error) {
  // Child process errors can contain the supplied directory.
  if (!error.status) throw error
  process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true })
}
