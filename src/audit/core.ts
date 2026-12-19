// This optional entry owns its WASM instances. Keep the root import lazy.
// Small synchronous helpers share a stateless instance. Large commands and
// stateful scans always use a fresh instance so their high water mark can die.
import { bind, loadModule } from '../wasm.js'
const module = await loadModule({})
export function auditEngine() {
  return bind(module, {}, 'database')
}
export function auditTask() {
  return auditEngine().audit
}
export const smallEngine = auditEngine()
export const { audit: smallCommand, mediaText } = smallEngine
