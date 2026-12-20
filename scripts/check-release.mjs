// Compare two installed tarballs against the published 0.3.0 release.
// No registry access or personal inputs are needed for the API checks.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const baseline = '0.3.0'
const integrity =
  'sha512-2y4U7DqGYaGDKjFM9FwbNWFWuIUda08doWXPNoIjRcZxu9FqcX2yl4JvexP8bZ8pjCm1e6TcfKQkNOTLWB37BQ=='
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const [prior, current, directory] = process.argv.slice(2)
if (!prior || !current)
  throw Error('Pass the 0.3.0 tarball, the new SDK tarball and optionally a rollout directory')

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
  // check-real imports the workspace dist, including the pricing helpers.
  // Verify that it matches the installed release before reading any input.
  for (const entry of readdirSync(builds[1], { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    if (!readFileSync(path).equals(readFileSync(join('dist', relative(builds[1], path)))))
      throw Error('Build the workspace and repack before comparing local data')
  }
  const rss = { CODEX_SESSION_RENDERER_RSS: '1' }
  run('bench-real.mjs', [directory, ...builds], {
    CODEX_SESSION_BENCH_MODES: 'blob-import,query,ranking'
  })
  run('check-worker-real.mjs', [directory, '--bench-folder', ...builds], rss)
  // 0.3.0 omitted paginated evidence. Check the corrected outputs against
  // the source rows, then time them on the new package.
  console.log('Checking the new build against raw records')
  run('check-real.mjs', [directory, '--zstd-blobs'])
  console.log('New build only (index 0)')
  run('bench-real.mjs', [directory, builds[1]], { CODEX_SESSION_BENCH_MODES: 'blob-detail,files' })
  run('check-worker-real.mjs', [directory, '--bench-detail', builds[1]], rss)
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
