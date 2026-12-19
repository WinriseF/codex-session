// Adapted from the MIT reference implementation. See vendor/README.md.
// Only interpret a small data-expression subset. Never run source or call host functions.
import { parse } from './acorn.js'
import type { Alias } from './tool-handles.js'
import type { AnyNode, Pattern } from 'acorn'

const UNKNOWN = Symbol('unknown')
// Unknown interpolations may occur in a stored function's *string literals*.
// Carry holes only while composing source. They never become a runtime value.
const HOLE = '\0'
class Incomplete {
  constructor(readonly pattern: string) {}
}
function isUnknown(value: unknown) {
  return value === UNKNOWN || value instanceof Incomplete
}
const MAX_EXPANSION = 128
const BLOCKED_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor'])

type LooseNode = AnyNode & Record<string, any>
type StaticFunction = {
  kind: 'function'
  origin: string
  node: LooseNode
  params: Pattern[]
  body: LooseNode
  env: Map<string, unknown>
}

class ToolResultRef {
  readonly kind = 'tool-result'
  constructor(readonly ordinal: number) {}
}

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
export type LiteralProbe = (source: string) => LiteralCall[] | undefined

export type ExecDecodeResult = {
  calls: DecodedToolCall[]
  diagnostics: string[]
  toolFree?: boolean
  partial?: boolean
  sessionAlias?: Alias
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Incomplete)
  )
}

function isStaticFunction(value: unknown): value is StaticFunction {
  return (
    isRecord(value) &&
    value.kind === 'function' &&
    Array.isArray(value.params) &&
    isRecord(value.body) &&
    value.env instanceof Map
  )
}

function memberName(node: LooseNode): string | undefined {
  if (node.type !== 'MemberExpression') return
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name
  if (
    node.computed &&
    node.property?.type === 'Literal' &&
    typeof node.property.value === 'string' &&
    !node.property.value.includes(HOLE)
  )
    return node.property.value
}

function toolsCallName(node: LooseNode): string | undefined {
  if (node.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return
  const object = node.callee.object as LooseNode
  if (object?.type !== 'Identifier' || object.name !== 'tools') return
  return memberName(node.callee as LooseNode)
}

function isToolsCall(node: LooseNode) {
  return (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'tools'
  )
}

const parseOptions = { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true } as const

// Only scalars and bounded string patterns survive a cell boundary. Never retain captured environments,
// tool results, or arbitrary object graphs from an earlier record.
type Stored = string | number | boolean | null | Incomplete
function storedSize(value: Stored) {
  return value instanceof Incomplete ? value.pattern.length : typeof value === 'string' ? value.length : 1
}
const MAX_STORED = 1024 * 1024
const MAX_HELPER = 16 * 1024

/** @internal Per-source state for timeline and detail readers. */
export class ExecDecoder {
  private values = new Map<string, Stored>()
  private helpers = new Map<string, LooseNode>()
  private size = 0
  private aliases = new Map<string, Alias>()

  constructor(
    readonly diagnostics = true,
    private readonly probe?: LiteralProbe
  ) {}

  fork() {
    const copy = new ExecDecoder(this.diagnostics, this.probe)
    copy.values = new Map(this.values)
    copy.size = this.size
    copy.aliases = new Map(this.aliases)
    return copy
  }

  store(key: unknown, value: unknown) {
    if (typeof key !== 'string') {
      this.values.clear()
      this.size = 0
      return
    }
    const old = this.values.get(key)
    if (old !== undefined) {
      this.size -= key.length + storedSize(old)
      this.values.delete(key)
    }
    if (
      value !== null &&
      !(value instanceof Incomplete) &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      typeof value !== 'number'
    )
      return
    const size = key.length + storedSize(value)
    if (key.length > 256 || size > MAX_STORED) return
    // A long session must still be able to define new helpers after key 128.
    while (this.values.size >= 128 || this.size + size > MAX_STORED) {
      const [first, entry] = this.values.entries().next().value!
      this.size -= first.length + storedSize(entry)
      this.values.delete(first)
    }
    this.size += size
    this.values.set(key, value)
  }

  load(key: unknown) {
    if (typeof key !== 'string') return UNKNOWN
    const value = this.values.get(key)
    if (value === undefined) return UNKNOWN
    this.values.delete(key)
    this.values.set(key, value)
    return value
  }

  // Only accept a single function expression. Parsing the whole string rules out trailing statements.
  helper(value: string) {
    if (value.length > MAX_HELPER) return
    const hit = this.helpers.get(value)
    if (hit) return hit
    try {
      let holes = 0
      const partial = value.includes(HOLE)
      const { body } = parse(
        '(' + value + '\n)',
        partial
          ? {
              ...parseOptions,
              onToken(token) {
                if (token.type.label === 'string')
                  holes += value.slice(token.start - 1, token.end - 1).split(HOLE).length - 1
              }
            }
          : parseOptions
      )
      // Reject dynamic syntax, comments, regexes, or template delimiters.
      if (partial && holes !== value.split(HOLE).length - 1) return
      if (body.length !== 1 || body[0].type !== 'ExpressionStatement') return
      const fn = body[0].expression
      if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return
      if (fn.generator) return
      if (this.helpers.size >= 16) this.helpers.clear()
      this.helpers.set(value, fn)
      return fn
    } catch {
      return
    }
  }

  decode(source: string, id: string): ExecDecodeResult {
    const direct = this.probe?.(source)
    if (direct) {
      // A literal-only program cannot change stored helpers or print an
      // alias, but a reused call ID must retire its previous alias.
      this.aliases.delete(id)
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
    }
    const result = decode(source, id, this)
    if (result.sessionAlias && id.length <= 256 && this.aliases.size < 128)
      this.aliases.set(id, result.sessionAlias)
    else this.aliases.delete(id)
    return result
  }

  takeAlias(id: string) {
    const alias = this.aliases.get(id)
    if (alias) this.aliases.delete(id)
    return alias
  }
}

export function decodeExecSource(source: string, outerCallId: string): ExecDecodeResult {
  return new ExecDecoder().decode(source, outerCallId)
}

function decode(source: string, outerCallId: string, state: ExecDecoder): ExecDecodeResult {
  let origin = source
  let invocation: LooseNode | undefined
  let partial = false
  let remaining = 2 ** 20
  function charge(n = 1) {
    remaining -= n
    if (remaining < 0) throw new RangeError()
  }
  function cloneEnv(env: Map<string, unknown>) {
    charge(env.size + 1)
    return new Map(env)
  }
  function printed(v: unknown): string {
    if (Array.isArray(v)) return join(v, ',')
    if (isRecord(v)) return '[object Object]'
    if (isUnknown(v)) throw new RangeError()
    const value = String(v)
    charge(value.length + 1)
    return value
  }
  function join(values: unknown[], sep: string) {
    charge(values.length + sep.length * Math.max(0, values.length - 1))
    return values.map((v) => (v == null ? '' : printed(v))).join(sep)
  }
  function toSerializable(value: unknown): unknown {
    charge(typeof value === 'string' ? value.length + 1 : 1)
    if (isUnknown(value)) return undefined
    if (Array.isArray(value)) return value.map(toSerializable)
    if (isRecord(value)) {
      if (value.kind === 'tool-result' || value.kind === 'function') return undefined
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, toSerializable(child)]))
    }
    return value
  }

  const diagnostics: string[] = []
  let writes: Set<LooseNode> | undefined
  const calls: DecodedToolCall[] = []
  if (source.length > 256 * 1024) {
    if (source.includes('store')) state.store(UNKNOWN, UNKNOWN)
    return { calls, diagnostics: ['EXEC_LIMIT'] }
  }
  let program: ReturnType<typeof parse>

  try {
    program = parse(source, parseOptions)
  } catch {
    return { calls, diagnostics: ['EXEC_SYNTAX'] }
  }

  const env = new Map<string, unknown>()
  let expansionCount = 0
  let sessionAlias: Alias | undefined
  let printCount = 0
  let printedOutput = false
  // Some wrappers print {id: result.session_id} instead of the complete result.
  // Only trust an alias bound to the sole statically identified command.
  function observePrint(expr: LooseNode, scope: Map<string, unknown>) {
    if (
      expr.type !== 'CallExpression' ||
      expr.callee.type !== 'Identifier' ||
      expr.callee.name !== 'text' ||
      scope.has('text')
    )
      return
    printCount++
    sessionAlias = undefined
    const arg = expr.arguments[0]
    let alias: Alias = 'number'
    let member = arg
    if (arg?.type === 'ObjectExpression' && arg.properties.length === 1) {
      const prop = arg.properties[0]
      if (
        prop.type !== 'Property' ||
        prop.computed ||
        prop.key.type !== 'Identifier' ||
        !['id', 'sid'].includes(prop.key.name)
      )
        return
      alias = prop.key.name as Alias
      member = prop.value
    }
    if (member?.type !== 'MemberExpression' || member.object.type !== 'Identifier') return
    const owner = scope.get(member.object.name)
    if (!(owner instanceof ToolResultRef) || owner.ordinal !== 0) return
    if (memberName(member) === 'output' && printCount === 1 && member === arg) printedOutput = true
    if (memberName(member) === 'session_id') {
      if (alias !== 'number' || printCount === 1) sessionAlias = alias
      else if (printCount === 2 && printedOutput) sessionAlias = 'outputThenId'
    }
  }

  const assignPattern = (pattern: LooseNode, value: unknown, target: Map<string, unknown>) => {
    if (pattern.type === 'RestElement') {
      assignPattern(pattern.argument, value, target)
      return
    }
    if (pattern.type === 'AssignmentPattern') {
      assignPattern(pattern.left, value === undefined ? evaluate(pattern.right, target) : value, target)
      return
    }
    if (pattern.type === 'Identifier') {
      target.set(pattern.name, value)
      return
    }
    if (pattern.type === 'ArrayPattern' && Array.isArray(value)) {
      pattern.elements.forEach((element: LooseNode | null, index: number) => {
        if (element) assignPattern(element, value[index], target)
      })
      return
    }
    if (pattern.type === 'ObjectPattern' && isRecord(value)) {
      for (const property of pattern.properties as LooseNode[]) {
        if (property.type !== 'Property') continue
        const keyNode = property.key as LooseNode
        const key = keyNode.type === 'Identifier' ? keyNode.name : keyNode.value
        if (typeof key === 'string' && !key.includes(HOLE)) assignPattern(property.value, value[key], target)
      }
    }
  }

  const callFunction = (fn: StaticFunction, args: unknown[], site: LooseNode): unknown => {
    if (++expansionCount > MAX_EXPANSION) throw new RangeError()
    const local = cloneEnv(fn.env)
    const previous = origin,
      caller = invocation
    origin = fn.origin
    if (origin !== source) {
      invocation ??= site
      if (origin.includes(HOLE)) partial = true
    }
    try {
      fn.params.forEach((parameter, index) =>
        assignPattern(
          parameter as LooseNode,
          parameter.type === 'RestElement' ? args.slice(index) : args[index],
          local
        )
      )
      if (fn.body.type === 'BlockStatement') return executeStatements(fn.body.body as LooseNode[], local)
      return evaluate(fn.body, local)
    } finally {
      origin = previous
      invocation = caller
    }
  }

  const evaluateCall = (node: LooseNode, currentEnv: Map<string, unknown>): unknown => {
    const toolName = toolsCallName(node)
    if (toolName && !currentEnv.has('tools')) {
      charge(node.end - node.start)
      if (calls.length >= MAX_EXPANSION) {
        diagnostics.push('exec 内工具调用超过安全展开上限，剩余调用保持原始源码')
        return UNKNOWN
      }
      const argumentNodes = node.arguments as LooseNode[]
      const values = argumentNodes.map((argument) => evaluate(argument, currentEnv))
      const site = invocation ?? node
      if (invocation) charge(site.end - site.start)
      const rawInput = argumentNodes[0]
        ? origin.slice(argumentNodes[0].start, argumentNodes[0].end)
        : undefined
      const ordinal = calls.length
      calls.push({
        id: `${outerCallId}:${ordinal}`,
        ordinal,
        name: toolName,
        input: toSerializable(values.length <= 1 ? values[0] : values),
        inputSource: rawInput?.includes(HOLE) ? undefined : rawInput,
        ...(invocation && { fromStore: true }),
        source: source.slice(site.start, site.end),
        start: site.start,
        end: site.end
      })
      return new ToolResultRef(ordinal)
    }

    const callee = node.callee as LooseNode
    const invoked =
      callee.type !== 'Identifier' && callee.type !== 'MemberExpression'
        ? evaluate(callee, currentEnv)
        : undefined
    const args = (node.arguments as LooseNode[]).map((argument) => evaluate(argument, currentEnv))
    if (isStaticFunction(invoked)) return callFunction(invoked, args, node)
    if (callee.type === 'Identifier') {
      if (currentEnv.has(callee.name)) {
        const fn = currentEnv.get(callee.name)
        return isStaticFunction(fn) ? callFunction(fn, args, node) : UNKNOWN
      }
      if (callee.name === 'text') {
        observePrint(node, currentEnv)
        return undefined
      }
      if (callee.name === 'store') {
        ;(writes ??= new Set()).add(node)
        return state.store(args[0], args[1])
      }
      if (callee.name === 'load') return state.load(args[0])
      if (
        callee.name === 'eval' &&
        node.arguments[0]?.callee?.name === 'load' &&
        !currentEnv.has('load') &&
        (typeof args[0] === 'string' || args[0] instanceof Incomplete)
      ) {
        const script = args[0] instanceof Incomplete ? args[0].pattern : args[0]
        charge(script.length)
        const fn = state.helper(script)
        if (fn)
          return {
            kind: 'function',
            origin: '(' + script + '\n)',
            node: fn,
            params: fn.params,
            body: fn.body,
            env: cloneEnv(currentEnv)
          } satisfies StaticFunction
      }
      return UNKNOWN
    }

    if (callee.type !== 'MemberExpression') return UNKNOWN
    const name = memberName(callee)
    if (!name || BLOCKED_PROPERTIES.has(name)) return UNKNOWN
    const ownerNode = callee.object as LooseNode
    if (ownerNode.type === 'Identifier' && ownerNode.name === 'Promise' && name === 'all')
      return Array.isArray(args[0]) ? args[0] : UNKNOWN
    if (ownerNode.type === 'Identifier' && ownerNode.name === 'Object') {
      if (!isRecord(args[0])) return UNKNOWN
      if (name === 'keys') return Object.keys(args[0])
      if (name === 'values') return Object.values(args[0])
      if (name === 'entries') return Object.entries(args[0])
    }
    if (ownerNode.type === 'Identifier' && ownerNode.name === 'Array' && name === 'from')
      return Array.isArray(args[0]) ? [...args[0]] : UNKNOWN
    if (ownerNode.type === 'Identifier' && ownerNode.name === 'JSON' && name === 'stringify') {
      try {
        return JSON.stringify(toSerializable(args[0]))
      } catch {
        throw new RangeError()
      }
    }

    const owner = evaluate(ownerNode, currentEnv)
    if (name === 'toString' && isStaticFunction(owner) && !args.length)
      return owner.origin.includes(HOLE) ? UNKNOWN : owner.origin.slice(owner.node.start, owner.node.end)
    if (Array.isArray(owner)) {
      charge(owner.length + 1)
      const callback = args[0]
      if (name === 'join') {
        if (owner.some(isUnknown) || isUnknown(args[0])) return UNKNOWN
        return join(owner, typeof args[0] === 'string' ? args[0] : ',')
      }
      if (name === 'slice')
        return owner.slice(
          typeof args[0] === 'number' ? args[0] : undefined,
          typeof args[1] === 'number' ? args[1] : undefined
        )
      if (name === 'concat') {
        for (const arg of args) charge(Array.isArray(arg) ? arg.length : 1)
        return owner.concat(...args.map((value) => (Array.isArray(value) ? value : [value])))
      }
      if (name === 'map' && isStaticFunction(callback))
        return owner
          .slice(0, MAX_EXPANSION)
          .map((value, index) => callFunction(callback, [value, index, owner], node))
      if (name === 'filter' && isStaticFunction(callback)) {
        let known = true
        const filtered = owner.filter((value, index) => {
          const keep = callFunction(callback, [value, index, owner], node)
          if (isUnknown(keep)) known = false
          return Boolean(keep)
        })
        return known ? filtered : UNKNOWN
      }
    }
    if (
      name === 'replace' &&
      (typeof owner === 'string' || owner instanceof Incomplete) &&
      typeof args[0] === 'string'
    ) {
      const text = owner instanceof Incomplete ? owner.pattern : owner
      const replacement =
        args[1] instanceof Incomplete ? args[1].pattern : args[1] === UNKNOWN ? HOLE : args[1]
      if (typeof replacement !== 'string' || replacement.includes('$')) return UNKNOWN
      charge(text.length + replacement.length + 1)
      const next = text.replace(args[0], replacement)
      return next.includes(HOLE) ? new Incomplete(next) : next
    }
    if (typeof owner === 'string') {
      charge(owner.length + 1)
      if (name === 'trim') return owner.trim()
      if (name === 'toLowerCase') return owner.toLowerCase()
      if (name === 'toUpperCase') return owner.toUpperCase()
      if (name === 'slice')
        return owner.slice(
          typeof args[0] === 'number' ? args[0] : undefined,
          typeof args[1] === 'number' ? args[1] : undefined
        )
      if (name === 'concat') return owner.concat(...args.map(printed))
    }
    return UNKNOWN
  }

  const evaluate = (node: LooseNode | null | undefined, currentEnv: Map<string, unknown>): unknown => {
    charge()
    if (!node) return undefined
    switch (node.type) {
      case 'Literal':
        return node.regex || node.bigint || (typeof node.value === 'string' && node.value.includes(HOLE))
          ? UNKNOWN
          : node.value
      case 'Identifier':
        if (node.name === 'undefined') return undefined
        return currentEnv.has(node.name) ? currentEnv.get(node.name) : UNKNOWN
      case 'ArrayExpression': {
        const values: unknown[] = []
        let complete = true
        for (const el of node.elements) {
          if (el?.type === 'SpreadElement') {
            const part = evaluate(el.argument, currentEnv)
            if (Array.isArray(part)) {
              charge(part.length)
              for (const entry of part) values.push(entry)
            } else complete = false
          } else values.push(evaluate(el, currentEnv))
        }
        return complete ? values : UNKNOWN
      }
      case 'ObjectExpression': {
        const value: Record<string, unknown> = Object.create(null)
        for (const property of node.properties as LooseNode[]) {
          if (property.type === 'SpreadElement') {
            const spread = evaluate(property.argument, currentEnv)
            if (isRecord(spread)) {
              for (const key of Object.keys(spread)) {
                charge()
                if (!BLOCKED_PROPERTIES.has(key)) value[key] = spread[key]
              }
            }
            continue
          }
          if (property.type !== 'Property' || property.kind !== 'init') continue
          const keyNode = property.key as LooseNode
          const key = property.computed
            ? evaluate(keyNode, currentEnv)
            : keyNode.type === 'Identifier'
              ? keyNode.name
              : keyNode.value
          if (typeof key === 'string' && key.includes(HOLE)) return UNKNOWN
          if ((typeof key === 'string' || typeof key === 'number') && !BLOCKED_PROPERTIES.has(String(key)))
            value[String(key)] = evaluate(property.value, currentEnv)
        }
        return value
      }
      case 'TaggedTemplateExpression':
      case 'TemplateLiteral': {
        const raw = node.type === 'TaggedTemplateExpression'
        if (
          raw &&
          (node.tag.type !== 'MemberExpression' ||
            node.tag.object.type !== 'Identifier' ||
            node.tag.object.name !== 'String' ||
            currentEnv.has('String') ||
            memberName(node.tag) !== 'raw')
        )
          return UNKNOWN
        const template = raw ? node.quasi : node
        let value = ''
        for (let index = 0; index < template.quasis.length; index++) {
          const part = template.quasis[index].value
          value += raw ? part.raw : (part.cooked ?? part.raw)
          if (index < template.expressions.length) {
            const expression = evaluate(template.expressions[index], currentEnv)
            if (expression instanceof Incomplete) {
              charge(expression.pattern.length)
              value += expression.pattern
            } else if (expression === UNKNOWN) value += HOLE
            else value += printed(expression)
          }
        }
        return value.includes(HOLE) ? new Incomplete(value) : value
      }
      case 'BinaryExpression': {
        const left = evaluate(node.left, currentEnv)
        const right = evaluate(node.right, currentEnv)
        if (isUnknown(left) || isUnknown(right)) return UNKNOWN
        if (node.operator === '+')
          return typeof left === 'string' || typeof right === 'string'
            ? printed(left) + printed(right)
            : Number(printed(left)) + Number(printed(right))
        if (node.operator === '===') return left === right
        if (node.operator === '!==') return left !== right
        if (
          (node.operator === '==' || node.operator === '!=') &&
          (Array.isArray(left) || Array.isArray(right))
        )
          return UNKNOWN
        if (node.operator === '==') return left == right
        if (node.operator === '!=') return left != right
        return UNKNOWN
      }
      case 'LogicalExpression': {
        const left = evaluate(node.left, currentEnv)
        if (isUnknown(left)) return UNKNOWN
        if (node.operator === '&&') return left ? evaluate(node.right, currentEnv) : left
        if (node.operator === '||') return left ? left : evaluate(node.right, currentEnv)
        return left ?? evaluate(node.right, currentEnv)
      }
      case 'UnaryExpression': {
        const argument = evaluate(node.argument, currentEnv)
        if (isUnknown(argument)) return UNKNOWN
        if (node.operator === '!') return !argument
        if (node.operator === '+')
          return Array.isArray(argument) ? Number(printed(argument)) : Number(argument)
        if (node.operator === '-')
          return Array.isArray(argument) ? -Number(printed(argument)) : -Number(argument)
        if (node.operator === 'typeof') return typeof argument
        if (node.operator === 'void') return undefined
        return UNKNOWN
      }
      case 'ConditionalExpression': {
        const test = evaluate(node.test, currentEnv)
        return isUnknown(test) ? UNKNOWN : evaluate(test ? node.consequent : node.alternate, currentEnv)
      }
      case 'MemberExpression': {
        const owner = evaluate(node.object, currentEnv)
        const property = node.computed ? evaluate(node.property, currentEnv) : memberName(node)
        if (
          owner === UNKNOWN ||
          (typeof property !== 'string' && typeof property !== 'number') ||
          BLOCKED_PROPERTIES.has(String(property))
        )
          return UNKNOWN
        if (Array.isArray(owner) || typeof owner === 'string')
          return property === 'length'
            ? owner.length
            : Number.isInteger(Number(property))
              ? owner[Number(property)]
              : UNKNOWN
        // JS property access on a known plain object yields undefined for a
        // missing own field. A dynamic owner must remain unknown.
        if (!isRecord(owner) || isStaticFunction(owner)) return UNKNOWN
        if (
          owner.kind === 'tool-result' &&
          ['output', 'session_id', 'exit_code', 'cell_id'].includes(String(property))
        )
          return UNKNOWN
        return Object.hasOwn(owner, property) ? owner[String(property)] : undefined
      }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        return {
          kind: 'function',
          origin,
          node,
          params: node.params,
          body: node.body,
          env: cloneEnv(currentEnv)
        } satisfies StaticFunction
      case 'CallExpression':
        return evaluateCall(node, currentEnv)
      case 'AwaitExpression':
      case 'ChainExpression':
      case 'ParenthesizedExpression':
        return evaluate(node.argument ?? node.expression, currentEnv)
      case 'SequenceExpression': {
        let value: unknown
        for (const expression of node.expressions as LooseNode[]) value = evaluate(expression, currentEnv)
        return value
      }
      case 'AssignmentExpression': {
        const value = evaluate(node.right, currentEnv)
        if (node.operator === '=') assignPattern(node.left, value, currentEnv)
        return value
      }
      default:
        return UNKNOWN
    }
  }

  const executeStatement = (statement: LooseNode, currentEnv: Map<string, unknown>): unknown => {
    charge()
    switch (statement.type) {
      case 'VariableDeclaration':
        for (const declaration of statement.declarations as LooseNode[])
          assignPattern(declaration.id, evaluate(declaration.init, currentEnv), currentEnv)
        return
      case 'ExpressionStatement':
        return evaluate(statement.expression, currentEnv)
      case 'ReturnStatement':
        return evaluate(statement.argument, currentEnv)
      case 'BlockStatement':
        return executeStatements(statement.body, currentEnv)
      case 'IfStatement': {
        const test = evaluate(statement.test, currentEnv)
        if (isUnknown(test)) {
          if (statement.consequent.type === 'ExpressionStatement') {
            observePrint(statement.consequent.expression, currentEnv)
            if (
              sessionAlias === 'outputThenId' &&
              (statement.alternate || memberName(statement.test) !== 'session_id')
            )
              sessionAlias = undefined
          }
          return UNKNOWN
        }
        const branch = test ? statement.consequent : statement.alternate
        return branch ? executeStatement(branch as LooseNode, currentEnv) : undefined
      }
      case 'ForOfStatement': {
        const values = evaluate(statement.right, currentEnv)
        if (!Array.isArray(values)) return UNKNOWN
        for (const value of values.slice(0, MAX_EXPANSION)) {
          if (++expansionCount > MAX_EXPANSION) break
          const local = cloneEnv(currentEnv)
          const left = statement.left as LooseNode
          if (left.type === 'VariableDeclaration') assignPattern(left.declarations[0].id, value, local)
          else assignPattern(left, value, local)
          executeStatement(statement.body, local)
        }
        return
      }
      case 'FunctionDeclaration':
        if (statement.id?.name)
          currentEnv.set(statement.id.name, {
            kind: 'function',
            origin,
            node: statement,
            params: statement.params,
            body: statement.body,
            env: cloneEnv(currentEnv)
          } satisfies StaticFunction)
        return
      default:
        return UNKNOWN
    }
  }

  const executeStatements = (statements: LooseNode[], currentEnv: Map<string, unknown>): unknown => {
    let value: unknown
    // Reserve lexical bindings before evaluating their initializers (including shadowed APIs).
    for (const s of statements) {
      if (s.type === 'VariableDeclaration')
        for (const d of s.declarations) {
          if (d.id.type === 'Identifier') currentEnv.set(d.id.name, UNKNOWN)
        }
      if (s.type === 'FunctionDeclaration' && s.id) currentEnv.set(s.id.name, UNKNOWN)
    }
    for (const statement of statements) {
      value = executeStatement(statement, currentEnv)
      if (statement.type === 'ReturnStatement') break
    }
    return value
  }

  const result: ExecDecodeResult = { calls, diagnostics }
  try {
    executeStatements(program.body as LooseNode[], env)
    // Data-only expressions can still contain conditional writes to the helper cache.
    if (!calls.length && program.body.every((node) => staticStatement(node))) result.toolFree = true
  } catch {
    if (source.includes('store')) state.store(UNKNOWN, UNKNOWN)
    return { calls: [], diagnostics: ['EXEC_LIMIT'] }
  }
  if (partial && calls.length) result.partial = true
  if (sessionAlias && calls.length === 1 && calls[0].name === 'exec_command')
    result.sessionAlias = sessionAlias
  // Timeline consumers need counts, not diagnostic strings for individual call sites.
  // Keep the second walk for possible writes in uncertain control flow.
  if (!state.diagnostics && !source.includes('store') && !source.includes('\\u')) return result
  const seen = new Set(calls.map((c) => c.start))
  const stack: LooseNode[] = [program as LooseNode]
  let unresolved = 0
  while (stack.length) {
    const node = stack.pop()!
    if (isToolsCall(node) && !seen.has(node.start)) unresolved++
    // A conditional overwrite that depends on live data invalidates the previous binding.
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'store' &&
      !writes?.has(node)
    ) {
      const key = node.arguments[0]
      state.store(key?.type === 'Literal' ? key.value : UNKNOWN, UNKNOWN)
    }
    for (const item of Object.values(node)) {
      if (Array.isArray(item)) {
        for (const child of item) if (child?.type) stack.push(child)
      } else if (item?.type) stack.push(item as LooseNode)
    }
  }
  if (unresolved) diagnostics.push('EXEC_UNRESOLVED:' + unresolved)
  return result
}

const dataMethods = new Set([
  'filter',
  'find',
  'map',
  'join',
  'split',
  'indexOf',
  'slice',
  'substring',
  'trim',
  'includes',
  'test',
  'startsWith',
  'endsWith',
  'toLowerCase',
  'toUpperCase'
])
// Only suppress the opaque marker for proven data expressions and storage/printing.
// Unknown callees, conditional execution and computed tool names stay visible.
function staticStatement(node: LooseNode, names?: Set<string>): boolean {
  const check = (child: LooseNode): boolean => staticStatement(child, names)
  switch (node.type) {
    case 'EmptyStatement':
    case 'Literal':
      return true
    case 'ExpressionStatement':
    case 'ChainExpression':
      return check(node.expression)
    case 'Identifier':
      return node.name === 'ALL_TOOLS' || !!names?.has(node.name)
    case 'UnaryExpression':
      return node.operator !== 'delete' && check(node.argument)
    case 'MemberExpression':
      return check(node.object) && (!node.computed || check(node.property))
    case 'VariableDeclaration':
      return node.declarations.every((d: LooseNode) => !d.init || check(d.init))
    case 'LogicalExpression':
    case 'BinaryExpression':
      return check(node.left) && check(node.right)
    case 'TemplateLiteral':
      return node.expressions.every(check)
    case 'ArrayExpression':
      return node.elements.every((e: LooseNode | null) => !e || check(e))
    case 'ObjectExpression':
      return node.properties.every(
        (p: LooseNode) => p.type === 'Property' && !p.computed && p.kind === 'init' && check(p.value)
      )
    case 'CallExpression':
      if (
        node.callee.type === 'MemberExpression' &&
        dataMethods.has(memberName(node.callee) ?? '') &&
        check(node.callee.object)
      ) {
        return node.arguments.every((arg: LooseNode) =>
          arg.type === 'ArrowFunctionExpression' && arg.params.every((p) => p.type === 'Identifier')
            ? staticStatement(arg.body, new Set(arg.params.map((p: LooseNode) => p.name)))
            : check(arg)
        )
      }
      if (
        node.callee.type === 'MemberExpression' &&
        memberName(node.callee) === 'toString' &&
        !node.arguments.length
      )
        return ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.callee.object.type)
      return (
        node.callee.type === 'Identifier' &&
        ['store', 'load', 'text'].includes(node.callee.name) &&
        node.arguments.every(check)
      )
    default:
      return false
  }
}
