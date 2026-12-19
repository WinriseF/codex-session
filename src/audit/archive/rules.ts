// Adapted from the MIT reference. See vendor/README.md.
import { smallCommand } from '../core.js'
import { SessionError } from '../../types.js'
import { limit } from '../../wasm.js'
import type { SessionCompressionRecord as Entry, SessionCompressionRuleId as Rule } from '../types.js'
import type { Plan, Preset } from './editor.js'
export * from './editor.js'

export function presetPlan(rows: Entry[], preset: Preset) {
  const plan: Plan = new Map()
  if (preset === 'custom') return plan
  for (let i = 0; i < rows.length; i += 2048) {
    const page = rows.slice(i, i + 2048).map(({ sequence, actions }) => {
      // Reject boxed values and arbitrary toJSON methods before crossing the bridge.
      if (!Array.isArray(actions) || actions.some((r) => typeof r !== 'string'))
        throw new SessionError('RESOURCE_LIMIT')
      return [limit(sequence, 0xffffffff), actions]
    })
    const selected = smallCommand<[number, Rule[]][]>({ preset: [preset === 'deep', page] })
    for (const [seq, rules] of selected) plan.set(seq, rules)
  }
  return plan
}
