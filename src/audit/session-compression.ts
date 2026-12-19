// Adapted from the MIT reference. See vendor/README.md.
import { scanSessionCompression, type Progress } from './archive/scan.js'
import { prepare } from './archive/export.js'
import { defaults, type Plan } from './archive/rules.js'
import type { SessionCompressionSelection } from './types.js'
export { scanSessionCompression }

// For callers without an existing interactive scan.
export async function compressSessionRecords(
  file: File,
  selections: SessionCompressionSelection[],
  progress?: Progress,
  signal?: AbortSignal
) {
  const scan = await scanSessionCompression(file, progress, signal)
  const plan: Plan = new Map()
  for (const { sequence, ruleId } of selections) {
    const list = plan.get(sequence)
    if (list) list.push(ruleId)
    else plan.set(sequence, [ruleId])
  }
  return prepare(file, scan, { plan, options: defaults, keep: new Map() }, undefined, signal)
}
