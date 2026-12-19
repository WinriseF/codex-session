// Optional private capability on SDK timelines. The standalone analytics
// entry must also accept older timelines and never load WASM itself.
import type { SessionOrder, TimelineFilter } from '../timeline.js'
/** @internal */
export const collectionBackend = Symbol('collection')
/** @internal */
export type CollectionBackend = (filter: TimelineFilter, order: SessionOrder) => string[]

export const UNKNOWN_PROJECT = '__unknown_project__'

export function normalizeProjectKey(cwd?: string | null) {
  const normalized = cwd?.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) return UNKNOWN_PROJECT
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized
}

export function localDateKey(timestamp?: string | Date) {
  if (!timestamp) return
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp
  if (Number.isNaN(date.getTime())) return
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-')
}
