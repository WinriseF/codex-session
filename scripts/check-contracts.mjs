// Compare public SDK entry points in both directions. Run against any
// previous local dist/; no package installs or source files are required.
import { resolve, sep } from 'node:path'
import ts from 'typescript'

const entries = ['index', 'audit/index', 'audit/analytics', 'images']
const [before, after = 'dist', flag] = process.argv.slice(2)
if (!before) throw Error('Pass the previous SDK dist directory')
const files = entries.map((entry) => [before, after].map((root) => resolve(root, entry + '.d.ts')))
const options = {
  noEmit: true,
  strict: true,
  exactOptionalPropertyTypes: true,
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
  lib: ['lib.es2022.d.ts'],
  types: ['node']
}
// TS gives classes from two installed copies distinct private identities.
// Compare their public surfaces, including constructors and method types.
const host = ts.createCompilerHost(options)
const read = host.readFile
const roots = [before, after].map((p) => resolve(p) + sep)
host.readFile = (path) => {
  const source = read(path)
  if (!source || !roots.some((r) => resolve(path).startsWith(r)) || !path.endsWith('.d.ts')) return source
  const file = ts.createSourceFile(path, source, options.target)
  const hidden = []
  for (const node of file.statements)
    if (ts.isClassDeclaration(node))
      for (const member of node.members)
        if (member.modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) hidden.push(member)
  return hidden.reverse().reduce((text, member) => text.slice(0, member.pos) + text.slice(member.end), source)
}
const program = ts.createProgram(files.flat(), options, host)
const errors = ts.getPreEmitDiagnostics(program)
if (errors.length)
  throw Error(
    ts.formatDiagnosticsWithColorAndContext(errors, {
      getCurrentDirectory: process.cwd,
      getNewLine: () => '\n',
      getCanonicalFileName: (name) => name
    })
  )
const check = program.getTypeChecker()
function surface(path) {
  const file = program.getSourceFile(path)
  const symbols = check.getExportsOfModule(check.getSymbolAtLocation(file))
  const types = new Map()
  for (const item of symbols) {
    const s = item.flags & ts.SymbolFlags.Alias ? check.getAliasedSymbol(item) : item
    if (s.flags & ts.SymbolFlags.Type) types.set('type ' + item.name, check.getDeclaredTypeOfSymbol(s))
    if (s.flags & ts.SymbolFlags.Value)
      types.set('value ' + item.name, check.getTypeOfSymbolAtLocation(s, s.valueDeclaration ?? file))
  }
  return types
}
for (const [i, pair] of files.entries()) {
  const [previous, current] = pair.map(surface)
  console.log(entries[i], previous.size, 'public symbols')
  if (flag === '--exact') {
    for (const name of current.keys())
      if (!previous.has(name)) {
        console.error(name, 'added')
        process.exitCode = 1
      }
  }
  for (const [name, old] of previous) {
    const next = current.get(name)
    if (next && check.isTypeAssignableTo(old, next) && check.isTypeAssignableTo(next, old)) continue
    process.exitCode = 1
    console.error(
      name,
      !next ? 'missing' : !check.isTypeAssignableTo(old, next) ? 'prior to current' : 'current to prior'
    )
  }
}
