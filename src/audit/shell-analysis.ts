// Adapted from the MIT reference. See vendor/README.md.
import { assetBytes } from '../wasm.js'
import { Language, Parser, type Node as SyntaxNode } from './runtime.js'
import { auditTask } from './core.js'
import type { ProcessRun, ShellAnalysis, ShellDialect } from './types.js'

type ParserDialect = Exclude<ShellDialect, 'generic'>
export const SHELL_WASM_PATH = new URL('./', import.meta.url).href

const GRAMMAR_FILES: Record<ParserDialect, string> = {
  powershell: 'tree-sitter-pwsh.wasm',
  bash: 'tree-sitter-bash.wasm',
  cmd: 'tree-sitter-batch.wasm'
}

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

function nameNode(node: SyntaxNode, dialect: ParserDialect) {
  if (dialect === 'powershell') return node.childForFieldName('command_name')
  if (dialect === 'bash') return node.childForFieldName('name')
  return node.namedChildren.find((child) => child.type === 'command_name') ?? null
}

// Expose grammar facts once per ancestor. Rust counts descendants and
// derives loop, branch and pipeline context in two passes over this table.
function syntax(root: SyntaxNode, dialect: ParserDialect) {
  if (root.hasError) return { errors: countErrors(root) }
  const ids = new Map<number, number>()
  const parents: [string, number | undefined][] = []
  const nodes = root.descendantsOfType(dialect === 'cmd' ? 'cmd' : 'command').map((node) => {
    const path: SyntaxNode[] = []
    let current = node.parent
    while (current && !ids.has(current.id)) {
      path.push(current)
      current = current.parent
    }
    let parent = current ? ids.get(current.id) : undefined
    while (path.length) {
      const next = path.pop()!
      parents.push([next.type, parent])
      parent = parents.length - 1
      ids.set(next.id, parent)
    }
    return [node.startIndex, node.endIndex, nameNode(node, dialect)?.text, parent]
  })
  return { nodes: [nodes, parents] }
}

async function parse(
  source: string,
  dialect: ParserDialect,
  parsers: Map<ParserDialect, Parser>,
  baseUrl: string,
  signal?: AbortSignal
) {
  try {
    let parser = parsers.get(dialect)
    if (!parser) {
      const language = await loadLanguage(dialect, baseUrl)
      parser = new Parser()
      parser.setLanguage(language)
      parsers.set(dialect, parser)
    }
    const tree = parser.parse(source)
    if (!tree) return 'missing'
    try {
      return syntax(tree.rootNode, dialect)
    } finally {
      tree.delete()
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { unavailable: error instanceof Error ? error.message : '未知错误' }
  }
}

type Result = ShellAnalysis | { source: string; dialect: ParserDialect }

export async function analyzeShellProcesses(
  processes: ProcessRun[],
  baseUrl = SHELL_WASM_PATH,
  signal?: AbortSignal
) {
  if (!processes.length) return
  const run = auditTask()
  const rows: [string, string | undefined][] = []
  let size = 0
  for (const p of processes) {
    rows.push([p.command, p.shellHint])
    size += p.command.length
    if (rows.length === 1024 || size >= 512 * 1024) {
      run({ dialects: rows })
      size = rows.length = 0
    }
  }
  if (rows.length) run({ dialects: rows })
  const plan = run<[ShellDialect, ParserDialect][]>('shellPlan')
  // Only successful, short shell scripts are reusable within this one job.
  const cache = new Map<string, { id: string; analysis: ShellAnalysis }>()
  const parsers = new Map<ParserDialect, Parser>()
  try {
    for (const [index, process] of processes.entries()) {
      if (signal?.aborted) throw new DOMException('Session 解析已取消', 'AbortError')
      const [label, parser] = plan[index]
      const direct = process.executionMode === 'argv'
      const key =
        !direct && process.command.length <= 4096 ? parser + ':' + label + ':' + process.command : undefined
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
      const tree = direct ? undefined : await parse(process.command, parser, parsers, baseUrl, signal)
      let result = run<Result>({
        shell: {
          begin: {
            id: process.id,
            source: process.command,
            label,
            parser,
            direct,
            argv: direct ? process.argv : undefined,
            tree
          }
        }
      })
      while ('source' in result) {
        const resume = await parse(result.source, result.dialect, parsers, baseUrl, signal)
        result = run<Result>({ shell: { resume } })
      }
      result.structuralIssue ??= undefined
      for (const command of result.commands) {
        command.parentId ??= undefined
        command.subcommand ??= undefined
      }
      process.analysis = result
      if (key && !result.errorCount && result.commands.length <= 32) {
        if (cache.size === 512) cache.clear()
        cache.set(key, { id: process.id, analysis: result })
      }
    }
  } finally {
    for (const parser of parsers.values()) parser.delete()
  }
}
