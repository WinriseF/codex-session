import type { FilePatch } from './types.js'
import { bind, loadModule } from '../wasm.js'
import type { WasmSource } from '../types.js'
export type PatchInput = Pick<FilePatch, 'path' | 'oldPath' | 'operation' | 'diff'>
export type PatchAnalysis = {
  mode: FilePatch['diffMode']
  additions: number
  deletions: number
  normalizedPatch?: string
}
export type PatchAnalyzer = (patch: PatchInput) => PatchAnalysis
export async function createPatchAnalyzer(options: { wasm?: WasmSource } = {}): Promise<PatchAnalyzer> {
  const task = bind(await loadModule(options), {}, 'database')
  return (patch) => task.timeline<PatchAnalysis>({ patch })
}
