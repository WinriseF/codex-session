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

type Packet = {
  items: ShellAnalysis[]
  parse?: [ParserDialect, string | null]
  done?: boolean
}

export async function analyzeShellProcesses(
  processes: ProcessRun[],
  baseUrl = SHELL_WASM_PATH,
  signal?: AbortSignal
) {
  if (!processes.length) return
  const run = auditTask()
  const rows = []
  let size = 0
  for (const p of processes) {
    const direct = p.executionMode === 'argv'
    rows.push({ id: p.id, source: p.command, hint: p.shellHint, direct, argv: direct ? p.argv : undefined })
    size += p.command.length
    if (rows.length === 1024 || size >= 512 * 1024) {
      run({ shell: { add: rows } })
      size = rows.length = 0
    }
  }
  if (rows.length) run({ shell: { add: rows } })
  await driveShell(processes, run, baseUrl, signal)
}

/** @internal The detail reader already owns the original input and process IDs. */
export async function driveShell(
  processes: ProcessRun[],
  run: ReturnType<typeof auditTask>,
  baseUrl = SHELL_WASM_PATH,
  signal?: AbortSignal
) {
  const parsers = new Map<ParserDialect, Parser>()
  try {
    let index = 0
    let shell: unknown = 'next'
    for (;;) {
      if (signal?.aborted) throw new DOMException('Session 解析已取消', 'AbortError')
      const packet = run<Packet>({ shell })
      for (const result of packet.items) {
        result.structuralIssue ??= undefined
        for (const command of result.commands) {
          command.parentId ??= undefined
          command.subcommand ??= undefined
        }
        processes[index++].analysis = result
      }
      if (packet.done) break
      shell = 'next'
      if (packet.parse) {
        const [dialect, nested] = packet.parse
        const source = nested ?? processes[index].command
        shell = { parsed: await parse(source, dialect, parsers, baseUrl, signal) }
      }
    }
  } finally {
    for (const parser of parsers.values()) parser.delete()
  }
}
