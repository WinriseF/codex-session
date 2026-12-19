import { createTimeline } from '../dist/index.js'
import { analyzeDetail, estimateApiCost as price } from '../dist/audit/index.js'
const catalog = {
  unitTokens: 1000000,
  models: Object.fromEntries(
    ['gpt-5.4', 'gpt-6.1-sol'].map((m) => [
      m,
      { rates: { input: 2, cachedInput: 1, cacheWriteInput: 2, output: 5 } }
    ])
  )
}
export const recordPayload = (record) => record.payload
export const estimateApiCost = (usage, fallback) => price(usage, catalog, fallback)
export async function detail(rows, shell = false) {
  const input = new File(
    rows.map((row) => JSON.stringify(row) + '\n'),
    'test.jsonl'
  )
  return (await analyzeDetail(input, { shell })).result
}
export const parse = (records) => detail(records.map((r) => r.record))
export async function analyze(file) {
  const db = await createTimeline()
  try {
    return await db.analyze(file)
  } finally {
    db.dispose()
  }
}
export const call = (call_id, name, args) => ({
  type: 'response_item',
  payload: { type: 'function_call', name, call_id, arguments: JSON.stringify(args) }
})
export const patch = (changes, success = true) => ({
  type: 'event_msg',
  payload: { type: 'patch_apply_end', success, changes }
})
