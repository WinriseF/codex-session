// Tree-sitter emits one large ts_lex switch per grammar. V8's optimizing
// compiler can use hundreds of MiB on that single function. Keep the pinned
// transition bodies and macros, dispatching a page of states at a time.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'

function pageLexer(source, header) {
  const macros = header.match(/#define START_LEXER\(\)[\s\S]*?#define END_STATE\(\) return result;\n/)?.[0]
  if (
    !macros ||
    createHash('sha256').update(macros).digest('hex') !==
      '7c8bbddbac75d718d605d075a2003ffef222b0cc2cce82b7d67ff24da8a15247'
  )
    throw Error('Review lexer macro changes')
  const start = source.indexOf('static bool ts_lex(TSLexer *lexer, TSStateId state) {')
  const end = source.indexOf('\n}', start) + 2
  const original = source.slice(start, end)
  const states = Array.from(original.matchAll(/^    case (\d+):[\s\S]*?END_STATE\(\);/gm))
  if (
    start < 0 ||
    !states.length ||
    states.some(([_, index], i) => Number(index) !== i) ||
    states.map((s) => s[0]).join('\n') !==
      original.split('  switch (state) {\n')[1]?.split('\n    default:')[0]
  )
    throw Error('Review generated lexer states')
  const width = 32,
    helpers = [],
    dispatch = []
  for (let i = 0; i < states.length; i += width) {
    const name = 'lex_page_' + i
    // ADVANCE and SKIP jump to next_state. Return the next state after
    // advancing exactly once. Carry the previous acceptance across pages.
    helpers.push(`
static __attribute__((noinline)) int ${name}(TSLexer *lexer, TSStateId state, bool *accepted) {
  bool result = *accepted, skip = false;
  int32_t lookahead = lexer->lookahead;
  bool eof = lexer->eof(lexer);
  switch (state) {
${states
  .slice(i, i + width)
  .map(([body]) => body.replace('END_STATE();', 'return result ? -1 : -2;'))
  .join('\n')}
    default: return -2;
  }
next_state:
  *accepted = result;
  lexer->advance(lexer, skip);
  return state;
}`)
    dispatch.push(`case ${i / width}: next = ${name}(lexer, state, &accepted); break;`)
  }
  const lexer = `${helpers.join('\n')}
static bool ts_lex(TSLexer *lexer, TSStateId state) {
  bool accepted = false;
  for (;;) {
    int next;
    switch (state / ${width}) {
      ${dispatch.join('\n      ')}
      default: return false;
    }
    if (next < 0) return next == -1;
    state = (TSStateId)next;
  }
}`
  return (source.slice(0, start) + lexer + source.slice(end)).replace('#pragma clang optimize off', '')
}

// Freestanding declarations for the functions exported by web-tree-sitter.
// No host libc is linked into these side modules.
const headers = {
  'stdlib.h':
    '#include <stddef.h>\nvoid *malloc(size_t); void *calloc(size_t,size_t); void *realloc(void*,size_t); void free(void*);',
  'stdio.h': '#include <stddef.h>',
  'string.h':
    '#include <stddef.h>\nvoid *memcpy(void*,const void*,size_t); void *memmove(void*,const void*,size_t); void *memset(void*,int,size_t); int strcmp(const char*,const char*);',
  'assert.h':
    'void __assert_fail(const char*,const char*,unsigned,const char*);\n#define assert(e) ((e)?(void)0:__assert_fail(#e,"scanner.c",__LINE__,__func__))',
  'ctype.h': '#define isdigit(c) ((unsigned)(c)-48u<10u)',
  'wctype.h':
    'int iswspace(unsigned); int iswalpha(unsigned); int iswalnum(unsigned); int iswdigit(unsigned);'
}

export function buildGrammars(sysroot, host) {
  const lld = join(
    sysroot,
    'lib',
    'rustlib',
    host,
    'bin',
    process.platform === 'win32' ? 'rust-lld.exe' : 'rust-lld'
  )
  for (const grammar of ['bash', 'batch', 'pwsh']) {
    const dir = join('target', 'grammars', grammar)
    const source = join('node_modules', 'tree-sitter-' + grammar, 'src')
    mkdirSync(dir, { recursive: true })
    for (const [file, body] of Object.entries(headers)) writeFileSync(join(dir, file), body + '\n')
    const read = (file) => readFileSync(join(source, file), 'utf8').replaceAll('\r\n', '\n')
    writeFileSync(join(dir, 'parser.c'), pageLexer(read('parser.c'), read('tree_sitter/parser.h')))
    const imports = join(dir, 'runtime-imports.txt')
    writeFileSync(
      imports,
      'malloc calloc free realloc memcpy memmove memset strcmp __assert_fail iswspace iswalpha iswalnum iswdigit'
        .split(' ')
        .join('\n') + '\n'
    )
    const units = grammar === 'batch' ? ['parser'] : ['parser', 'scanner']
    const objects = units.map((unit) => {
      const obj = join(dir, unit + '.o')
      execFileSync(
        process.env.CC_wasm32_unknown_unknown ?? 'clang',
        [
          '--target=wasm32-unknown-unknown',
          '-ffreestanding',
          '-Oz',
          '-fPIC',
          '-fvisibility=hidden',
          '-I' + dir,
          '-I' + source,
          '-c',
          join(unit === 'parser' ? dir : source, unit + '.c'),
          '-o',
          obj
        ],
        { stdio: 'inherit' }
      )
      return obj
    })
    const symbol = 'tree_sitter_' + (grammar === 'pwsh' ? 'powershell' : grammar)
    const binary = join(dir, 'grammar.wasm')
    const output = 'dist/audit/tree-sitter-' + grammar + '.wasm'
    execFileSync(
      lld,
      [
        '-flavor',
        'wasm',
        '--shared',
        '--no-entry',
        '--experimental-pic',
        '--strip-all',
        '--allow-undefined-file=' + imports,
        '--export=' + symbol,
        ...objects,
        '-o',
        binary
      ],
      { stdio: 'inherit' }
    )
    writeFileSync(output + '.gz', gzipSync(readFileSync(binary), { level: 9 }))
    rmSync(output, { force: true })
  }
}
