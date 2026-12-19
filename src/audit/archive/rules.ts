// Adapted from the MIT reference. See vendor/README.md.
import { smallCommand } from '../core.js'
import { SessionError } from '../../types.js'
import { limit } from '../../wasm.js'
import type { SessionCompressionRecord as Entry, SessionCompressionRuleId as Rule } from '../types.js'

import { rules, type Plan, type Preset } from './editor.js'
export * from './editor.js'

export function presetPlan(rows: Entry[], preset: Preset) {
  const plan: Plan = new Map()
  if (preset === 'custom') return plan
  // Rust decides priority once per distinct ordered list. Cache only for this
  // call, since callers may edit the actions or switch presets between calls.
  const cache = new Map<string, Rule[]>()
  for (const { sequence, actions } of rows) {
    limit(sequence, 0xffffffff)
    if (!actions.length) continue
    // Rule names never contain commas. Reject malformed keys before lookup.
    for (const rule of actions)
      if (typeof rule !== 'string' || !Object.hasOwn(rules, rule)) throw new SessionError('RESOURCE_LIMIT')
    const key = actions.length === 1 ? actions[0] : actions.join(',')
    let result = cache.get(key)
    if (!result) {
      result =
        smallCommand<[number, Rule[]][]>({ preset: [preset === 'deep', [[sequence, actions]]] })[0]?.[1] ?? []
      if (cache.size >= 4096) cache.clear()
      cache.set(key, result)
    }
    if (result.length) plan.set(sequence, result.slice())
  }
  return plan
}
