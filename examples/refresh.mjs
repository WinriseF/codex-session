// Host-owned index for historical inputs. Keep an active append-only session
// separate (createSessionTail). A revision must identify immutable content under
// the same decoder, SDK version and parsing options. Omit it when uncertain.
import { summarizeMany } from '@winrisef/codex-session'

export async function refresh(entries, previous = new Map(), signal) {
  const next = new Map()
  const changed = []
  for (const { id, revision, open } of entries) {
    if (next.has(id)) throw new Error('Duplicate source ID')
    const cached = previous.get(id)
    if (revision != null && cached?.revision === revision && cached.summary) {
      next.set(id, cached)
    } else {
      next.set(id, null) // Reserve the input order even if files finish out of order.
      changed.push({ id, revision, open })
    }
  }
  for await (const result of summarizeMany(
    changed.map((entry) => entry.open),
    { signal }
  )) {
    const { id, revision } = changed[result.index]
    next.set(id, 'error' in result ? { error: result.error } : { revision, summary: result.summary })
  }
  return next
}
