// This optional entry owns its WASM instances. Keep the root import lazy.
// Small synchronous helpers share a stateless instance. Large commands and
// stateful scans always use a fresh instance so their high water mark can die.
import { bind, loadModule } from '../wasm.js'
const module = await loadModule({})
export function auditTask() {
  return bind(module, {}, 'database').timeline
}
export const smallCommand = auditTask()
