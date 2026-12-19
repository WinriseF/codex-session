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
