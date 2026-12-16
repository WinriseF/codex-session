// Adapted from the MIT reference implementation. See vendor/README.md.
// Only interpret a small data-expression subset. Never run source or call host functions.
import { parse } from './acorn.js'
import type { AnyNode, Pattern } from 'acorn'

const UNKNOWN = Symbol('unknown')
const MAX_EXPANSION = 128
const BLOCKED_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor'])

type LooseNode = AnyNode & Record<string, any>
type StaticFunction = {
  kind: 'function'
  params: Pattern[]
  body: LooseNode
  env: Map<string, unknown>
}

type ToolResultRef = {
  kind: 'tool-result'
  ordinal: number
}

export type DecodedToolCall = {
  id: string
  ordinal: number
  name: string
  input?: unknown
  inputSource?: string
  source: string
  start: number
  end: number
}

export type ExecDecodeResult = {
  calls: DecodedToolCall[]
  diagnostics: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string')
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

function cloneEnv(env: Map<string, unknown>) {
  return new Map(env)
}

export function decodeExecSource(source: string, outerCallId: string): ExecDecodeResult {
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
    const value = String(v ?? '')
    charge(value.length + 1)
    return value
  }
  function join(values: unknown[], sep: string) {
    charge(values.length + sep.length * Math.max(0, values.length - 1))
    return values.map(printed).join(sep)
  }
  function toSerializable(value: unknown): unknown {
    charge(typeof value === 'string' ? value.length + 1 : 1)
    if (value === UNKNOWN) return undefined
    if (Array.isArray(value)) return value.map(toSerializable)
    if (isRecord(value)) {
      if (value.kind === 'tool-result' || value.kind === 'function') return undefined
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, toSerializable(child)]))
    }
    return value
  }

  const diagnostics: string[] = []
  const calls: DecodedToolCall[] = []
  if (source.length > 256 * 1024) return { calls, diagnostics: ['EXEC_LIMIT'] }
  let program: ReturnType<typeof parse>

  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true
    })
  } catch {
    return { calls, diagnostics: ['EXEC_SYNTAX'] }
  }

  const env = new Map<string, unknown>()
  let expansionCount = 0

  const assignPattern = (pattern: LooseNode, value: unknown, target: Map<string, unknown>) => {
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
        if (typeof key === 'string') assignPattern(property.value, value[key], target)
      }
    }
  }

  const callFunction = (fn: StaticFunction, args: unknown[]): unknown => {
    if (++expansionCount > MAX_EXPANSION) return UNKNOWN
    const local = cloneEnv(fn.env)
    fn.params.forEach((parameter, index) => assignPattern(parameter as LooseNode, args[index], local))
    if (fn.body.type === 'BlockStatement') return executeStatements(fn.body.body as LooseNode[], local)
    return evaluate(fn.body, local)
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
      const rawInput = argumentNodes[0]
        ? source.slice(argumentNodes[0].start, argumentNodes[0].end)
        : undefined
      const ordinal = calls.length
      calls.push({
        id: `${outerCallId}:${ordinal}`,
        ordinal,
        name: toolName,
        input: toSerializable(values.length <= 1 ? values[0] : values),
        inputSource: rawInput,
        source: source.slice(node.start, node.end),
        start: node.start,
        end: node.end
      })
      return { kind: 'tool-result', ordinal } satisfies ToolResultRef
    }

    const callee = node.callee as LooseNode
    const args = (node.arguments as LooseNode[]).map((argument) => evaluate(argument, currentEnv))
    if (callee.type === 'Identifier') {
      if (callee.name === 'text') return undefined
      const fn = currentEnv.get(callee.name)
      return isStaticFunction(fn) ? callFunction(fn, args) : UNKNOWN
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
    if (Array.isArray(owner)) {
      charge(owner.length + 1)
      const callback = args[0]
      if (name === 'join') return join(owner, typeof args[0] === 'string' ? args[0] : ',')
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
          .map((value, index) => callFunction(callback, [value, index, owner]))
      if (name === 'filter' && isStaticFunction(callback))
        return owner.filter((value, index) => Boolean(callFunction(callback, [value, index, owner])))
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
        return node.regex || node.bigint ? UNKNOWN : node.value
      case 'Identifier':
        if (node.name === 'undefined') return undefined
        return currentEnv.has(node.name) ? currentEnv.get(node.name) : UNKNOWN
      case 'ArrayExpression':
        return node.elements.map((element: LooseNode | null) => evaluate(element, currentEnv))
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
          if ((typeof key === 'string' || typeof key === 'number') && !BLOCKED_PROPERTIES.has(String(key)))
            value[String(key)] = evaluate(property.value, currentEnv)
        }
        return value
      }
      case 'TemplateLiteral': {
        let value = ''
        for (let index = 0; index < node.quasis.length; index++) {
          value += node.quasis[index].value.cooked ?? node.quasis[index].value.raw
          if (index < node.expressions.length) {
            const expression = evaluate(node.expressions[index], currentEnv)
            if (expression === UNKNOWN) return UNKNOWN
            value += printed(expression)
          }
        }
        return value
      }
      case 'BinaryExpression': {
        const left = evaluate(node.left, currentEnv)
        const right = evaluate(node.right, currentEnv)
        if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN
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
        if (left === UNKNOWN) return UNKNOWN
        if (node.operator === '&&') return left ? evaluate(node.right, currentEnv) : left
        if (node.operator === '||') return left ? left : evaluate(node.right, currentEnv)
        return left ?? evaluate(node.right, currentEnv)
      }
      case 'UnaryExpression': {
        const argument = evaluate(node.argument, currentEnv)
        if (argument === UNKNOWN) return UNKNOWN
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
        return test === UNKNOWN ? UNKNOWN : evaluate(test ? node.consequent : node.alternate, currentEnv)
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
        return Object.hasOwn(owner, property) ? owner[String(property)] : undefined
      }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        return {
          kind: 'function',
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
        if (test === UNKNOWN) return UNKNOWN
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
    for (const statement of statements) value = executeStatement(statement, currentEnv)
    return value
  }

  try {
    executeStatements(program.body as LooseNode[], env)
  } catch {
    return { calls: [], diagnostics: ['EXEC_LIMIT'] }
  }
  const seen = new Set(calls.map((c) => c.start))
  const stack: LooseNode[] = [program as LooseNode]
  let unresolved = 0
  while (stack.length) {
    const node = stack.pop()!
    if (isToolsCall(node) && !seen.has(node.start)) unresolved++
    for (const item of Object.values(node)) {
      if (Array.isArray(item)) {
        for (const child of item) if (child?.type) stack.push(child)
      } else if (item?.type) stack.push(item as LooseNode)
    }
  }
  if (unresolved) diagnostics.push('EXEC_UNRESOLVED:' + unresolved)
  return { calls, diagnostics }
}
export function decodeExec(source: string, id: string) {
  return decodeExecSource(source, id).calls
}
