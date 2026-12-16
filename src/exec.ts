// Recognize direct tool call sites only. Parsing is static: never import,
// evaluate, resolve a variable, or run a function from the transcript.
import { parse } from './acorn.js'
import type { AnyNode, CallExpression } from 'acorn'

function literal(node: AnyNode) {
  if (node.type === 'Literal' && (typeof node.value === 'string' || typeof node.value === 'number'))
    return node.value
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

function property(node: AnyNode, computed: boolean) {
  return !computed && node.type === 'Identifier' ? node.name : literal(node)
}

// Only literal continuation identifiers are useful to the Rust correlator.
// If an object contains a spread or dynamic key it may override an earlier ID.
function handles(call: CallExpression) {
  const arg = call.arguments[0]
  if (arg?.type !== 'ObjectExpression') return
  const fields: Record<string, unknown> = {}
  for (const p of arg.properties) {
    if (p.type !== 'Property') return
    const key = property(p.key, p.computed)
    if (typeof key !== 'string') return
    if (['session_id', 'sessionId', 'cell_id', 'cellId'].includes(key)) fields[key] = literal(p.value)
  }
  return fields
}

function isNode(v: unknown): v is AnyNode {
  return !!v && typeof v === 'object' && 'type' in v && typeof v.type === 'string'
}
export function decodeExec(source: string) {
  if (!source.includes('tools') && !source.includes('\\')) return []
  try {
    const stack: AnyNode[] = [
      parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true
      })
    ]
    const calls: { name: string; input?: unknown; start: number }[] = []
    const shadows = (p: AnyNode) =>
      p.type === 'Identifier' ? p.name === 'tools' : /\btools\b/.test(source.slice(p.start, p.end))
    while (stack.length) {
      const node = stack.pop()!
      if (
        node.type === 'WithStatement' ||
        (node.type === 'CatchClause' && node.param && shadows(node.param)) ||
        (node.type === 'AssignmentExpression' && node.left.type !== 'MemberExpression' && shadows(node.left))
      )
        return []
      if (
        node.type === 'VariableDeclarator' ||
        node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration'
      ) {
        if (node.id && shadows(node.id)) return []
      }
      // Bodies defined here are not evidence of an invocation.
      if (
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression' ||
        node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration' ||
        node.type === 'ClassExpression'
      )
        continue
      if (node.type === 'CallExpression') {
        const c = node.callee
        // One syntactic call site per callback, independent of iteration count.
        // Ordinary declarations and callbacks passed to unknown code stay opaque.
        const callback =
          c.type === 'MemberExpression' &&
          ['map', 'flatMap', 'forEach'].includes(String(property(c.property, c.computed)))
            ? node.arguments[0]
            : c
        if (callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression') {
          if (
            callback.params.some(shadows) ||
            (callback.type === 'FunctionExpression' && callback.id?.name === 'tools')
          )
            return []
          stack.push(callback.body)
        }
        if (c.type === 'MemberExpression' && c.object.type === 'Identifier' && c.object.name === 'tools') {
          const name = property(c.property, c.computed)
          if (typeof name !== 'string' || !name || name.length > 1024 || calls.length >= 1024) return []
          calls.push({ name, input: handles(node), start: node.start })
        }
      }
      for (const child of Object.values(node)) {
        if (isNode(child)) stack.push(child)
        else if (Array.isArray(child)) for (const item of child) if (isNode(item)) stack.push(item)
      }
    }
    return calls.sort((a, b) => a.start - b.start)
  } catch {
    return []
  }
}
