// Adapted from the MIT reference. See vendor/README.md.
import { assetBytes } from '../wasm.js'
import { Language, Parser, type Node as SyntaxNode } from './runtime.js'
import { commandSummary } from './command-semantics.js'
import { auditTask, smallCommand } from './core.js'
import type { ParsedCommand, ProcessRun, ShellAnalysis, ShellDialect } from './types.js'

type ParserDialect = Exclude<ShellDialect, 'generic'>
type NodeContext = Pick<ParsedCommand, 'inLoop' | 'conditional' | 'inPipeline'>
type Counter = { value: number }

export const SHELL_WASM_PATH = new URL('./', import.meta.url).href

const GRAMMAR_FILES: Record<ParserDialect, string> = {
  powershell: 'tree-sitter-pwsh.wasm',
  bash: 'tree-sitter-bash.wasm',
  cmd: 'tree-sitter-batch.wasm'
}

const LOOP_NODES = new Set([
  'for_statement',
  'foreach_statement',
  'while_statement',
  'do_statement',
  'until_statement',
  'for_stmt'
])
const CONDITIONAL_NODES = new Set([
  'if_statement',
  'switch_statement',
  'case_statement',
  'conditional_expression',
  'if_stmt',
  'else_clause',
  'cond_exec',
  'try_statement'
])
const languages = new Map<string, Promise<Language>>()
let runtime: Promise<void> | undefined

function assetLocation(name: string, baseUrl: string) {
  const url = new URL(name, baseUrl)
  if (url.protocol !== 'file:') return url.href
  return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1')
}

function ensureRuntime(baseUrl: string) {
  runtime ??= Parser.init({ locateFile: () => assetLocation('web-tree-sitter.wasm', baseUrl) }).catch(
    (error) => {
      runtime = undefined
      throw error
    }
  )
  return runtime
}

// Hosts can still supply the original uncompressed grammar files. A CDN
// may already have applied Content-Encoding, so inspect the bytes first.
async function grammar(name: string, baseUrl: string) {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await assetBytes(new URL(name + '.gz', baseUrl))
  } catch (error) {
    if (baseUrl === SHELL_WASM_PATH) throw error
    return Language.load(assetLocation(name, baseUrl))
  }
  if (bytes[0] === 31 && bytes[1] === 139) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  }
  return Language.load(bytes)
}

async function loadLanguage(dialect: ParserDialect, baseUrl: string) {
  await ensureRuntime(baseUrl)
  const key = `${baseUrl}:${dialect}`
  let pending = languages.get(key)
  if (!pending) {
    pending = grammar(GRAMMAR_FILES[dialect], baseUrl).catch((error) => {
      languages.delete(key)
      throw error
    })
    languages.set(key, pending)
  }
  return pending
}

function explicitDialect(value: string | undefined): ParserDialect | undefined {
  const normalized = value?.toLowerCase()
  if (!normalized) return
  if (/powershell|pwsh/.test(normalized)) return 'powershell'
  if (/cmd|batch/.test(normalized)) return 'cmd'
  if (/bash|zsh|sh/.test(normalized)) return 'bash'
}

function maskQuoted(source: string) {
  let masked = ''
  let quote = ''
  let escaped = false
  for (const char of source) {
    if (escaped) {
      masked += ' '
      escaped = false
      continue
    }
    if (quote) {
      if (char === quote) quote = ''
      else if (char === '\\' || char === '`' || char === '^') escaped = true
      masked += ' '
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      masked += ' '
      continue
    }
    masked += char
  }
  return masked
}

function dialectScores(source: string) {
  const syntax = maskQuoted(source)
  return {
    powershell:
      (/\b(?:Get|Set|New|Remove|Write|Select|Where|ForEach|Sort|Measure|Format|Test|Join|Resolve|Start|Stop|Invoke)-[A-Za-z]/.test(
        syntax
      )
        ? 5
        : 0) +
      (/\$[A-Za-z_][\w:]*\s*=|\[pscustomobject\]|@\(|-ErrorAction\b|\|\s*%\s*\{/.test(syntax) ? 3 : 0) +
      (/`[nr]|\$null\b|\$_\b/.test(syntax) ? 2 : 0),
    bash:
      (/^#!.*\b(?:ba|z|k)?sh\b/m.test(syntax) ? 6 : 0) +
      (/\{[^\s{},]*,[^\s{}]*\}/.test(syntax) ? 3 : 0) +
      (/\b(?:then|fi|done|do|elif|export|source)\b|\[\[|\$\{|\$\(/.test(syntax) ? 3 : 0) +
      (/(?:^|[;\s])(?:set -[a-z]*[eux]|[A-Za-z_][A-Za-z0-9_]*=)|\/dev\/null/.test(syntax) ? 2 : 0),
    cmd:
      (/%[^%\r\n]+%|![^!\r\n]+!|%%[A-Za-z]/.test(syntax) ? 4 : 0) +
      (/\b(?:setlocal|endlocal|goto|call|errorlevel)\b|\bfor\s+\/[fdlr]\b/i.test(syntax) ? 4 : 0) +
      (/^\s*@?echo\s+off\b/im.test(syntax) ? 3 : 0)
  }
}

function strongestDialect(scores: ReturnType<typeof dialectScores>) {
  const entries = Object.entries(scores) as Array<[ParserDialect, number]>
  const [dialect, score] = entries.sort((left, right) => right[1] - left[1])[0]
  return score > 0 ? { dialect, score } : undefined
}

function sessionDialect(
  processes: ProcessRun[],
  scoresByProcess: ReturnType<typeof dialectScores>[]
): ParserDialect {
  const totals = { powershell: 0, bash: 0, cmd: 0 }
  for (const [index, process] of processes.entries()) {
    const hint = explicitDialect(process.shellHint)
    if (hint) totals[hint] += 20
    const scores = scoresByProcess[index]
    for (const dialect of Object.keys(totals) as ParserDialect[]) totals[dialect] += scores[dialect]
  }
  return (
    (Object.entries(totals) as Array<[ParserDialect, number]>).sort(
      (left, right) => right[1] - left[1]
    )[0]?.[0] ?? 'bash'
  )
}

function processDialect(
  process: ProcessRun,
  preferred: ParserDialect,
  scores: ReturnType<typeof dialectScores>
): { label: ShellDialect; parser: ParserDialect } {
  const hinted = explicitDialect(process.shellHint)
  if (hinted) return { label: hinted, parser: hinted }
  const detected = strongestDialect(scores)
  if (detected && detected.score >= 3) return { label: detected.dialect, parser: detected.dialect }
  return { label: 'generic', parser: preferred }
}

function countErrors(node: SyntaxNode): number {
  // Skip only clean roots. Inside a recovered tree the flags on intermediate
  // nodes can omit missing descendants, so count every node iteratively.
  if (!node.hasError) return 0
  let count = 0
  const stack = [node]
  while (stack.length) {
    const current = stack.pop()!
    if (current.isError || current.isMissing) count++
    for (const child of current.children) stack.push(child)
  }
  return count
}

function commandTypes(dialect: ParserDialect) {
  return dialect === 'cmd' ? ['cmd'] : ['command']
}

function nodeContext(node: SyntaxNode, dialect: ParserDialect, inherited?: NodeContext): NodeContext {
  let inLoop = inherited?.inLoop ?? false
  let conditional = inherited?.conditional ?? false
  let inPipeline = inherited?.inPipeline ?? false
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (LOOP_NODES.has(parent.type)) inLoop = true
    if (CONDITIONAL_NODES.has(parent.type)) conditional = true
    if (
      (parent.type === 'pipeline' || parent.type === 'pipe_stmt') &&
      parent.descendantsOfType(commandTypes(dialect)).length > 1
    )
      inPipeline = true
  }
  return { inLoop, conditional, inPipeline }
}

function nameNode(node: SyntaxNode, dialect: ParserDialect) {
  if (dialect === 'powershell') return node.childForFieldName('command_name')
  if (dialect === 'bash') return node.childForFieldName('name')
  return node.namedChildren.find((child) => child.type === 'command_name') ?? null
}

type StaticCommand = {
  name: string
  normalizedName: string
  subcommand: string | null
  category: ParsedCommand['category']
  dynamic: boolean
  nested: { source: string; dialect: ParserDialect } | null
}
type Recovery = {
  issue: string | null
  fragments: { start: number; end: number; pipeline: boolean; command: StaticCommand }[]
}

function script(
  source: string,
  dialect: ParserDialect,
  nested: boolean,
  name?: string,
  direct = false,
  argv?: string[]
) {
  const run =
    source.length > 16384 || (argv && argv.reduce((n, s) => n + s.length, 0) > 16384)
      ? auditTask()
      : smallCommand
  return run<StaticCommand | null>({
    script: { source: argv?.length ? '' : source, dialect, nested, name, direct, argv }
  })
}

function label({ name, normalizedName, subcommand, category, dynamic }: StaticCommand) {
  return {
    name,
    normalizedName,
    subcommand: subcommand ?? undefined,
    category,
    summary: dynamic ? '运行动态命令' : commandSummary(normalizedName, subcommand ?? undefined)
  }
}

function parsedCommand(
  node: SyntaxNode,
  dialect: ParserDialect,
  processId: string,
  depth: number,
  parentId: string | undefined,
  counter: Counter,
  inherited?: NodeContext
) {
  const raw = node.text.trim()
  const parsed = script(raw, dialect, depth < 3, nameNode(node, dialect)?.text)
  if (!parsed) return
  const context = nodeContext(node, dialect, inherited)
  const command: ParsedCommand = {
    id: `${processId}:command:${counter.value++}`,
    ...label(parsed),
    raw,
    start: node.startIndex,
    end: node.endIndex,
    depth,
    parentId,
    confidence: parsed.dynamic ? 'partial' : 'confirmed',
    ...context
  }
  return { command, nested: parsed.nested }
}

async function extractScript(options: {
  source: string
  dialect: ParserDialect
  displayDialect: ShellDialect
  baseUrl: string
  processId: string
  depth: number
  parentId?: string
  counter: Counter
  parsers: Map<ParserDialect, Parser>
  inherited?: NodeContext
}): Promise<{ commands: ParsedCommand[]; errorCount: number; notes: string[]; structuralIssue?: string }> {
  let parser = options.parsers.get(options.dialect)
  if (!parser) {
    const language = await loadLanguage(options.dialect, options.baseUrl)
    parser = new Parser()
    parser.setLanguage(language)
    options.parsers.set(options.dialect, parser)
  }
  const tree = parser.parse(options.source)
  if (!tree) return { commands: [], errorCount: 1, notes: ['Shell 语法树生成失败'] }
  try {
    const root = tree.rootNode
    let errorCount = countErrors(root)
    const partial = root.hasError || errorCount > 0
    const run = options.source.length > 16384 ? auditTask() : smallCommand
    const recovery = partial ? run<Recovery>({ recover: [options.source, options.dialect] }) : undefined
    const issue = recovery?.issue ?? undefined
    const dialectName = options.displayDialect === 'generic' ? options.dialect : options.displayDialect
    const notes = partial
      ? [
          issue
            ? `${dialectName} 脚本结构异常：${issue}`
            : `${dialectName} 语法包未覆盖部分写法，已用安全分词补充已知命令`
        ]
      : []
    const commands: ParsedCommand[] =
      recovery?.fragments.map(({ start, end, pipeline, command }) => ({
        id: options.processId + ':command:' + options.counter.value++,
        ...label(command),
        raw: options.source.slice(start, end).trim(),
        start,
        end,
        depth: options.depth,
        parentId: options.parentId,
        confidence: issue ? 'partial' : 'confirmed',
        inLoop: options.inherited?.inLoop ?? false,
        conditional: options.inherited?.conditional ?? false,
        inPipeline: options.inherited?.inPipeline || pipeline
      })) ?? []
    if (partial) return { commands, errorCount: Math.max(errorCount, 1), notes, structuralIssue: issue }
    let nestedStructuralIssue: string | undefined
    for (const node of root
      .descendantsOfType(commandTypes(options.dialect))
      .sort((left, right) => left.startIndex - right.startIndex)) {
      const parsed = parsedCommand(
        node,
        options.dialect,
        options.processId,
        options.depth,
        options.parentId,
        options.counter,
        options.inherited
      )
      if (!parsed) continue
      const { command, nested } = parsed
      commands.push(command)
      if (!nested) continue
      const children = await extractScript({
        ...options,
        source: nested.source,
        dialect: nested.dialect,
        displayDialect: nested.dialect,
        depth: options.depth + 1,
        parentId: command.id,
        inherited: {
          inLoop: command.inLoop,
          conditional: command.conditional,
          inPipeline: command.inPipeline
        }
      })
      commands.push(...children.commands)
      notes.push(...children.notes)
      errorCount += children.errorCount
      nestedStructuralIssue ??= children.structuralIssue
    }
    return { commands, errorCount, notes, structuralIssue: nestedStructuralIssue }
  } finally {
    tree.delete()
  }
}

async function analyzeDirectProcess(
  process: ProcessRun,
  baseUrl: string,
  parsers: Map<ParserDialect, Parser>
): Promise<ShellAnalysis> {
  const parsed = script(process.command, 'bash', true, undefined, true, process.argv)
  if (!parsed)
    return { dialect: 'generic', status: 'opaque', commands: [], errorCount: 1, notes: ['直接执行参数为空'] }
  const root: ParsedCommand = {
    id: `${process.id}:command:0`,
    ...label(parsed),
    raw: process.command,
    start: 0,
    end: process.command.length,
    depth: 0,
    confidence: 'confirmed',
    inLoop: false,
    conditional: false,
    inPipeline: false
  }
  const nested = parsed.nested
  if (!nested) return { dialect: 'generic', status: 'complete', commands: [root], errorCount: 0, notes: [] }
  try {
    const children = await extractScript({
      source: nested.source,
      dialect: nested.dialect,
      displayDialect: nested.dialect,
      baseUrl,
      processId: process.id,
      depth: 1,
      parentId: root.id,
      counter: { value: 1 },
      parsers,
      inherited: { inLoop: false, conditional: false, inPipeline: false }
    })
    return {
      dialect: 'generic',
      status: children.errorCount ? 'partial' : 'complete',
      commands: [root, ...children.commands],
      errorCount: children.errorCount,
      structuralIssue: children.structuralIssue,
      notes: [...new Set(children.notes)]
    }
  } catch (error) {
    return {
      dialect: 'generic',
      status: 'partial',
      commands: [root],
      errorCount: 1,
      notes: [`嵌套 Shell AST 解析不可用：${error instanceof Error ? error.message : '未知错误'}`]
    }
  }
}

function fallbackAnalysis(process: ProcessRun, dialect: ShellDialect, message: string): ShellAnalysis {
  const parserDialect: ParserDialect = dialect === 'generic' ? 'bash' : dialect
  const parsed = /[\r\n;|&{}()]/.test(process.command)
    ? null
    : script(process.command, parserDialect, false, undefined, true)
  if (!parsed) return { dialect, status: 'opaque', commands: [], errorCount: 1, notes: [message] }
  return {
    dialect,
    status: 'partial',
    errorCount: 1,
    notes: [message],
    commands: [
      {
        id: `${process.id}:command:0`,
        ...label(parsed),
        raw: process.command,
        start: 0,
        end: process.command.length,
        depth: 0,
        confidence: 'partial',
        inLoop: false,
        conditional: false,
        inPipeline: false
      }
    ]
  }
}

export async function analyzeShellProcesses(
  processes: ProcessRun[],
  baseUrl = SHELL_WASM_PATH,
  signal?: AbortSignal
) {
  const scores = processes.map((p) => dialectScores(p.command))
  const preferred = sessionDialect(processes, scores)
  // Only successful, short shell scripts are reusable within this one job.
  const cache = new Map<string, { id: string; analysis: ShellAnalysis }>()
  const parsers = new Map<ParserDialect, Parser>()
  try {
    for (const [index, process] of processes.entries()) {
      if (signal?.aborted) throw new DOMException('Session 解析已取消', 'AbortError')
      if (process.executionMode === 'argv') {
        process.analysis = await analyzeDirectProcess(process, baseUrl, parsers)
        continue
      }
      const dialect = processDialect(process, preferred, scores[index])
      const key =
        process.command.length <= 4096
          ? dialect.parser + ':' + dialect.label + ':' + process.command
          : undefined
      const cached = key && cache.get(key)
      if (cached) {
        const rebase = (id: string) => process.id + id.slice(cached.id.length)
        process.analysis = {
          ...cached.analysis,
          notes: [...cached.analysis.notes],
          commands: cached.analysis.commands.map((c) => ({
            ...c,
            id: rebase(c.id),
            parentId: c.parentId && rebase(c.parentId)
          }))
        }
        continue
      }
      try {
        const result = await extractScript({
          source: process.command,
          dialect: dialect.parser,
          displayDialect: dialect.label,
          baseUrl,
          processId: process.id,
          depth: 0,
          counter: { value: 0 },
          parsers
        })
        process.analysis = {
          dialect: dialect.label,
          status: result.errorCount ? 'partial' : 'complete',
          commands: result.commands,
          errorCount: result.errorCount,
          structuralIssue: result.structuralIssue,
          notes: [...new Set(result.notes)]
        }
        if (key && !result.errorCount && result.commands.length <= 32) {
          if (cache.size === 512) cache.clear()
          cache.set(key, { id: process.id, analysis: process.analysis })
        }
      } catch (error) {
        if (signal?.aborted) throw error
        process.analysis = fallbackAnalysis(
          process,
          dialect.label,
          `Shell AST 解析不可用：${error instanceof Error ? error.message : '未知错误'}`
        )
      }
    }
  } finally {
    for (const parser of parsers.values()) parser.delete()
  }
}
