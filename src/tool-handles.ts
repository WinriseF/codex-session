// A cell identifies a whole script. A session identifies a shell process.
// Keep namespaces intact, and don't turn a literal null into a reusable ID.
export type Alias = 'id' | 'sid' | 'number' | 'outputThenId'
export function resultHandles(body: string, alias?: Alias, numericTail = false) {
  if (alias === 'outputThenId') alias = numericTail ? 'number' : undefined
  // Long command output rarely contains an ID. Check the short literal before
  // matching line boundaries and optional prefixes across the entire string.
  const cellId = /cell[_ ]id/i.test(body)
    ? body.match(
        /(?:^|\n)[ \t]*(?:Script running with |\{[ \t]*")?cell[_ ]id["'=: \t]+([\w.-]+(?::[\w.-]+)*)/i
      )?.[1]
    : undefined
  const sessions = body.includes('"session_id"') ? printedSessions(body) : undefined
  const sessionId =
    (/session[_ ]id/i.test(body)
      ? body.match(
          /(?:^|\n)[ \t]*(?:Process running with )?session[_ ]id["'=: \t]+([\w.-]+(?::[\w.-]+)*)/i
        )?.[1]
      : undefined) ?? (sessions?.length === 1 ? sessions[0] : undefined)
  return {
    cellId: valid(cellId),
    sessionId: valid(sessionId) ?? (alias ? printedAlias(body, alias) : undefined),
    sessions
  }
}

function valid(id: string | undefined) {
  return id && id !== 'null' && id !== 'undefined' && id.length <= 256 ? id : undefined
}

// Parallel scripts often label each process as {label, result: {chunk_id, ...}}.
// Recognize only bounded envelopes. Never interpret the command's output as a child result.
export function printedSessions(body: string) {
  const ids = new Set<string>()
  let remaining = 512
  function collect(item: unknown, depth: number) {
    if (--remaining < 0 || !item || typeof item !== 'object') return
    const obj = item as Record<string, unknown>
    const id = obj.session_id
    const process = typeof obj.chunk_id === 'string' && ('output' in obj || 'wall_time_seconds' in obj)
    if ((depth === 0 || process) && (typeof id === 'string' ? valid(id) : Number.isSafeInteger(id)))
      ids.add(String(id))
    if (process || depth === 3) return
    for (const key in obj) {
      if (remaining <= 0) break
      if (Object.hasOwn(obj, key) && key !== 'output' && key !== 'metadata') collect(obj[key], depth + 1)
    }
  }
  for (const line of body.split('\n', 256)) {
    if (line.length > 256 * 1024 || !line.includes('"session_id"') || !/^\s*[[{]/.test(line)) continue
    try {
      const value = JSON.parse(line)
      for (const item of Array.isArray(value) ? value : [value]) {
        collect(item, 0)
        if (ids.size > 128 || remaining <= 0) return
      }
    } catch {
      // Incomplete output cannot prove membership in this batch.
    }
  }
  if (ids.size) return [...ids]
}

// Called only for a known projection of a command's session_id.
export function printedAlias(body: string, alias: Alias) {
  const text = body.trimEnd()
  const last = text.slice(text.lastIndexOf('\n') + 1).trim()
  if (alias === 'number') return /^\d{1,15}$/.test(last) ? last : undefined
  const match = last.match(/^\s*\{\s*"(id|sid)"\s*:\s*(\d{1,16})\s*\}$/)
  if (match?.[1] === alias && Number.isSafeInteger(Number(match[2]))) return match[2]
}
