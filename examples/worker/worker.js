import { createSessionDatabase } from './sdk/index.js'

// Keep the instance inside this Worker across requests. Only metrics leave it.
const db = await createSessionDatabase()
let active
self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') {
    active?.abort()
    return
  }
  if (active) return
  try {
    if (data.type === 'load') {
      active = new AbortController()
      db.clear()
      const sources = data.files.map((input, index) => ({ sourceId: String(index), input }))
      await db.import(sources, {
        signal: active.signal,
        onProgress: (index, bytes) => self.postMessage({ type: 'progress', index, bytes })
      })
    }
    if (data.type === 'clear') db.clear()
    const filter = data.model ? { model: data.model } : {}
    self.postMessage({ type: 'result', metrics: db.query(filter) })
  } catch (error) {
    // The demo treats a new selection as one dataset. Hide partial imports.
    if (data.type === 'load') db.clear()
    self.postMessage({ type: 'error', code: error.code ?? 'INPUT_READ' })
  } finally {
    active = undefined
  }
}
self.postMessage({ type: 'ready' })
