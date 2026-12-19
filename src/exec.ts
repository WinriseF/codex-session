// Acorn owns JavaScript syntax and offsets. The Rust interpreter accepts a
// postorder tree of data nodes only. No program from a log is ever run.
import { parse } from './acorn.js'
import type { AnyNode } from 'acorn'
export type Alias = 'id' | 'sid' | 'number' | 'outputThenId'
import type { bind } from './wasm.js'

export type DecodedToolCall = {
  id: string
  ordinal: number
  name: string
  input?: unknown
  inputSource?: string
  fromStore?: boolean
  source: string
  start: number
  end: number
}
export type LiteralCall = { name: string; start: number; end: number; argument?: [number, number, unknown] }
export type ExecDecodeResult = {
  calls: DecodedToolCall[]
  diagnostics: string[]
  toolFree?: boolean
  partial?: boolean
  sessionAlias?: Alias
}

type Engine = Pick<ReturnType<typeof bind>, 'exec' | 'literalCalls'>
type Site = Pick<DecodedToolCall, 'name' | 'start' | 'end' | 'input' | 'inputSource' | 'fromStore'> & {
  special?: [(string | number)[], number][]
}
type Reply = Omit<ExecDecodeResult, 'calls'> & { calls: Site[] }
type Node = AnyNode & Record<string, any>
const options = { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true } as const

// Rust declares the child fields and opcodes. Children precede their
// parent, whose header packs its arity, label kind and one-byte opcode.
const encoder = new TextEncoder()
type Layout = Map<string, { op: number; fields: string[] }>
let grammar: Layout | undefined
function layout(engine: Engine) {
  return (grammar ??= new Map(
    engine.exec<[string, string[]][]>(control(32)).map(([name, fields], op) => [name, { op, fields }])
  ))
}
const control = (flag: number) => Uint8Array.of(flag, 0, 0, 0)

function tree(source: string, flags: number, ops: Layout, page: Uint8Array) {
  const helper = flags === 4
  let holes = 0
  const program = parse(
    source,
    helper && source.includes('\0')
      ? {
          ...options,
          onToken(token) {
            if (token.type.label === 'string')
              holes += source.slice(token.start, token.end).split('\0').length - 1
          }
        }
      : options
  )
  if (helper && holes !== source.split('\0').length - 1) return
  let offset = 0
  let view = new DataView(page.buffer, page.byteOffset, page.length)
  function reserve(size: number) {
    if (offset + size <= page.length) return
    const next = new Uint8Array(Math.max(page.length * 2, offset + size))
    next.set(page)
    page = next
    view = new DataView(page.buffer)
  }
  function word(n: number) {
    view.setUint32(offset, n, true)
    offset += 4
  }
  function string(value: string) {
    reserve(value.length * 3 + 4)
    const { written } = encoder.encodeInto(value, page.subarray(offset + 4))
    word(written)
    offset += written
  }
  word(flags)
  if (!helper) string(source)
  function visit(n: Node | null | undefined) {
    if (!n) {
      reserve(4)
      return word(0)
    }
    const { type, start, end } = n
    const def = ops.get(type)
    let op = def?.op ?? ops.get('Unsupported')!.op
    let count = 0,
      tag = 0,
      label: any
    if (type === 'TemplateLiteral') {
      for (let i = 0; i < n.quasis.length; i++) {
        visit(n.quasis[i])
        if (i < n.expressions.length) visit(n.expressions[i])
      }
      count = n.quasis.length + n.expressions.length
    } else if (def) {
      for (const field of def.fields) {
        const child = n[field as keyof typeof n]
        if (Array.isArray(child)) {
          count += child.length
          for (const c of child) visit(c)
        } else {
          count++
          visit(child as Node)
        }
      }
      if (type === 'Literal') {
        if (n.regex || n.bigint || (typeof n.value === 'string' && /[\uD800-\uDFFF]/u.test(n.value)))
          op = ops.get('OtherLiteral')!.op
        else label = n.value
      } else if (type === 'TemplateElement') {
        const { raw, cooked } = n.value
        // String.raw may legitimately contain undecodable escape sequences.
        label = raw
        tag = cooked === raw ? 5 : typeof cooked === 'string' && !/[\uD800-\uDFFF]/u.test(cooked) ? 6 : 7
      } else if (type === 'Property') label = n.kind === 'init' && n.computed ? 'computed' : n.kind
      else label = n.name ?? n.operator ?? n.computed ?? n.generator
      if (!tag && label != null)
        tag = typeof label === 'string' ? 4 : typeof label === 'number' ? 3 : label ? 1 : 2
    } else {
      // Retain calls in unsupported statements for unresolved-site diagnostics.
      for (const child of Object.values(n)) {
        if (Array.isArray(child)) {
          for (const c of child)
            if (c?.type) {
              visit(c)
              count++
            }
        } else if (child?.type) {
          visit(child)
          count++
        }
      }
    }
    reserve(20)
    word((count << 11) | (tag << 8) | op)
    word(start)
    word(end)
    if (tag >= 4) {
      string(label)
      if (tag === 6) string(n.value.cooked)
    } else if (tag === 3) {
      view.setFloat64(offset, label, true)
      offset += 8
    }
  }
  visit(program)
  return page.subarray(0, offset)
}

type Stored = Pick<Site, 'input' | 'special'> & { ordinal: number }
function restore(site: Pick<Site, 'input' | 'special'>) {
  let input: any = site.input
  for (const [path, marker] of site.special ?? []) {
    const value = marker === 0 ? undefined : marker === 2 ? NaN : marker * Infinity
    if (!path.length) {
      input = value
      continue
    }
    let obj = input
    for (let i = 0; i < path.length - 1; i++) obj = obj[path[i]]
    obj[path.at(-1)!] = value
  }
  return input
}

/** @internal Per-input decoder. A fork can query prior stores without committing writes. */
export class ExecDecoder {
  private page?: Uint8Array
  private aliases = new Map<string, Alias>()
  constructor(
    private engine: Engine,
    private diagnostics = true,
    private provisional = false,
    private fast = true,
    private trackAliases = false
  ) {}
  fork() {
    const copy = new ExecDecoder(this.engine, this.diagnostics, true, this.fast, this.trackAliases)
    copy.aliases = new Map(this.aliases)
    return copy
  }
  takeAlias(id: string) {
    const alias = this.aliases.get(id)
    this.aliases.delete(id)
    return alias
  }
  decode(source: string, id: string): ExecDecodeResult {
    const result = this.read(source, id)
    if (!this.trackAliases) return result
    if (result.sessionAlias && id.length <= 256 && this.aliases.size < 128)
      this.aliases.set(id, result.sessionAlias)
    else this.aliases.delete(id)
    return result
  }
  private read(source: string, id: string): ExecDecodeResult {
    const direct = this.fast && this.engine.literalCalls(source)
    if (direct)
      return {
        calls: direct.map(({ name, start, end, argument }, ordinal) => ({
          id: id + ':' + ordinal,
          ordinal,
          name,
          input: argument?.[2],
          inputSource: argument ? source.slice(argument[0], argument[1]) : undefined,
          source: source.slice(start, end),
          start,
          end
        })),
        diagnostics: []
      }
    const answer = this.request(source) as Reply
    const { calls, diagnostics, toolFree, partial, sessionAlias } = answer
    return {
      calls: calls.map((site, ordinal) => ({
        id: id + ':' + ordinal,
        ordinal,
        name: site.name,
        input: restore(site),
        inputSource: site.inputSource ?? undefined,
        ...(site.fromStore && { fromStore: true }),
        source: source.slice(site.start, site.end),
        start: site.start,
        end: site.end
      })),
      diagnostics,
      ...(toolFree && { toolFree }),
      ...(partial && { partial }),
      ...(sessionAlias && { sessionAlias })
    }
  }
  project(source: string, seq: number, id?: string, stored?: Map<string, unknown>) {
    const values = this.request(source, seq)
    if (Array.isArray(values) && stored)
      for (const value of values) stored.set(id + ':' + value.ordinal, restore(value))
  }
  private request(source: string, seq = 0): Reply | Stored[] | undefined {
    const limit = () => {
      if (!this.provisional && source.includes('store')) this.engine.exec(control(16))
      return this.engine.exec<Reply | Stored[] | undefined>(control(128), seq)
    }
    if (source.length > 256 * 1024) return limit()
    const ops = layout(this.engine)
    const page = (this.page ??= new Uint8Array(16384))
    let nodes
    try {
      nodes = tree(source, +this.diagnostics | (+this.provisional << 1), ops, page)!
    } catch {
      return this.engine.exec(control(64), seq)
    }
    try {
      let answer = this.engine.exec<Reply | Stored[] | undefined | { parse: string }>(nodes, seq)
      while (answer && 'parse' in answer) {
        let helper
        try {
          helper = tree('(' + answer.parse + '\n)', 4, ops, page)
        } catch {
          /* invalid helper */
        }
        answer = this.engine.exec(helper ?? control(8), seq)
      }
      return answer
    } catch (error) {
      if ((error as { code?: string }).code === 'RESOURCE_LIMIT') return limit()
      throw error
    }
  }
}
