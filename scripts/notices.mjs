// Preserve upstream text, including each crate's own attribution.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const { packages } = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1'])
)
const texts = new Map()
const lines = [
  'Third-party notices for the SDK',
  '',
  'Includes Cargo dependencies, Acorn, adapted session modules and Tree-sitter assets.',
  'The Rust standard library is distributed under MIT or Apache-2.0 with exceptions.',
  'See share/doc/rust/COPYRIGHT-library.html in the corresponding Rust toolchain.',
  '',
  'Cargo packages and upstream license expressions',
  ''
]
for (const pkg of packages.filter((p) => p.source).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
  const files = {
    MIT: [
      { 'generic-array': 'LICENSE', 'simd-adler32': 'LICENSE.md', 'twox-hash': 'LICENSE.txt' }[pkg.name] ??
        'LICENSE-MIT'
    ],
    'Apache-2.0 OR BSL-1.0': ['LICENSE-BOOST'],
    '0BSD OR MIT OR Apache-2.0': ['LICENSE-MIT'],
    'MIT OR Zlib OR Apache-2.0': ['LICENSE-MIT.md'],
    Zlib: ['LICENSE'],
    'MIT/Apache-2.0': ['LICENSE-MIT'],
    'Apache-2.0 OR MIT': ['LICENSE-MIT'],
    'MIT OR Apache-2.0 OR Zlib': ['LICENSE-MIT'],
    'MIT OR Apache-2.0': ['LICENSE-MIT'],
    'Unlicense OR MIT': ['LICENSE-MIT'],
    '(MIT OR Apache-2.0) AND Unicode-3.0': ['LICENSE-MIT', 'LICENSE-UNICODE'],
    'MIT OR Apache-2.0 OR LGPL-2.1-or-later': ['AUTHORS'],
    'BSD-3-Clause': ['LICENSE'],
    'BSD-3-Clause AND BSD-2-Clause': ['LICENSE', 'LICENSE.BSD-3-Clause', 'LICENSE.BSD-2-Clause']
  }[pkg.license]
  if (!Array.isArray(files)) throw Error('Review license for ' + pkg.name)
  const name = pkg.name + ' ' + pkg.version
  lines.push(name + ' — ' + pkg.license)
  for (const file of files) {
    const body = readFileSync(join(dirname(pkg.manifest_path), file), 'utf8')
      .replaceAll('\r\n', '\n')
      .replace(/[ \t]+$/gm, '')
      .trimEnd()
    if (!texts.has(body)) texts.set(body, [])
    texts.get(body).push(name + ' / ' + file)
  }
}
for (const [body, names] of texts) lines.push('', '='.repeat(72), ...names, '', body)
const { version } = JSON.parse(readFileSync('node_modules/acorn/package.json', 'utf8'))
lines.push(
  '',
  '='.repeat(72),
  'Acorn ' + version + ' / LICENSE',
  '',
  readFileSync('node_modules/acorn/LICENSE', 'utf8').trimEnd()
)
lines.push(
  '',
  '='.repeat(72),
  'WinriseF/2025-blog-public 6e4cc13 / LICENSE',
  '',
  readFileSync('vendor/blog.LICENSE', 'utf8').trimEnd()
)
for (const name of ['web-tree-sitter', 'tree-sitter-bash', 'tree-sitter-batch', 'tree-sitter-pwsh']) {
  const pkg = JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8'))
  if (pkg.license !== 'MIT') throw Error('Review ' + name + ' license')
  lines.push(
    '',
    '='.repeat(72),
    name + ' ' + pkg.version + ' / LICENSE',
    '',
    readFileSync('node_modules/' + name + '/LICENSE', 'utf8')
      .replaceAll('\r\n', '\n')
      .trimEnd()
  )
}
const file = 'THIRD_PARTY_NOTICES.txt'
const content = lines.join('\n') + '\n'
if (process.argv.includes('--write')) writeFileSync(file, content)
else if (readFileSync(file, 'utf8') !== content) throw Error('Review Cargo licenses and run npm run notices')
