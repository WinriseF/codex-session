// Adapted from the MIT reference. See vendor/README.md.
import type { CommandCategory, ShellDialect } from './types.js'

export type CommandToken = {
  value: string
  raw: string
  quoted: boolean
  dynamic: boolean
}

import { auditTask, smallCommand } from './core.js'
type Flags = {
  category: CommandCategory
  read: boolean
  search: boolean
  visibility: 'show' | 'hide' | 'category'
  simple: boolean
}
const cache = new Map<string, Flags>()
function flags(name: string) {
  const hit = cache.get(name)
  if (hit) return hit
  const value = smallCommand<Flags>({ classify: name })
  if (name.length <= 96) {
    if (cache.size >= 256) cache.clear()
    cache.set(name, value)
  }
  return value
}

export function tokenizeCommand(source: string, dialect: ShellDialect): CommandToken[] {
  const run = source.length > 16384 ? auditTask() : smallCommand
  const words = run<(CommandToken | string)[]>({ tokenize: [source, dialect] })
  return words.map((word) =>
    typeof word === 'string' ? { value: word, raw: word, quoted: false, dynamic: false } : word
  )
}

export function normalizeCommandName(value: string) {
  return smallCommand<string>({ normalize: value })
}

export function commandCategory(name: string): CommandCategory {
  return flags(name).category
}

export function commandSubcommand(name: string, tokens: CommandToken[], commandIndex: number) {
  const args = tokens.slice(commandIndex + 1).map((t) => t.value)
  if (!args.length) return
  return smallCommand<string | null>({ subcommand: { name, args } }) ?? undefined
}

export function commandSummary(name: string, subcommand?: string) {
  return smallCommand<string>({ commandSummary: [name, subcommand] })
}

export function isReadCommandName(name: string) {
  return flags(normalizeCommandName(name)).read
}

export function isSearchCommandName(name: string) {
  return flags(normalizeCommandName(name)).search
}

export function isAuditCommand(command: { normalizedName: string; category: CommandCategory }) {
  return smallCommand<boolean>({ visible: [command.normalizedName, command.category] })
}

export { commandSignature } from './analytics.js'
