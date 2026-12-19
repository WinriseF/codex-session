// Reproduce the SDK source split on a working tree or a previous revision.
// Keep build tools, examples, tests, generated declarations and vendor code
// separate. The stricter runtime view also excludes bindings-only attributes.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const ref = process.argv[2]
const revision = ref && git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim()
const files = revision
  ? git('ls-tree', '-r', '--name-only', '-z', revision, '--', 'crates', 'src').split('\0')
  : ['crates', 'src'].flatMap((root) =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.parentPath.replaceAll('\\', '/') + '/' + e.name)
    )
const read = (path) => (revision ? git('show', revision + ':' + path) : readFileSync(path, 'utf8'))
function lines(source) {
  return source.split(/\r?\n/).filter((line) => line.trim() && !/^\s*(?:\/\/|\/\*|\* |[*]\/)/.test(line))
    .length
}
const share = (rs, ts) => Number(((100 * rs) / (rs + ts)).toFixed(2))
let rust = 0,
  bindings = 0,
  typescript = 0,
  declarations = 0
for (const path of files) {
  if (/^src\/.*\.ts$/.test(path)) {
    const n = lines(read(path))
    if (path.endsWith('.d.ts')) declarations += n
    else typescript += n
  }
  if (/^crates\/[^/]+\/src\/.*\.rs$/.test(path)) {
    // All inline test modules are top-level and rustfmt closes them at column zero.
    const shipped = read(path).replace(/^#\[cfg\(test\)\]\s*mod tests \{[\s\S]*?^\}/gm, '')
    const runtime = shipped
      .replace(/^\s*#\[cfg_attr\(\s*feature = "bindings",[\s\S]*?\)\]\s*$/gm, '')
      .replace(/^\s*#\[cfg\(feature = "bindings"\)\]\s*pub use [^;]+;/gm, '')
    const n = lines(shipped)
    rust += n
    bindings += n - lines(runtime)
  }
}
console.log(
  JSON.stringify(
    {
      source: revision ?? 'workspace',
      rust,
      typescript,
      rustPercent: share(rust, typescript),
      bindingsOnlyRust: bindings,
      handwrittenDeclarations: declarations,
      conservativeRustPercent: share(rust - bindings, typescript + declarations),
      generatedContractLines:
        !revision && existsSync('dist/contracts.d.ts') ? lines(read('dist/contracts.d.ts')) : undefined
    },
    null,
    2
  )
)
