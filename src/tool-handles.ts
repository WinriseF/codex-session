// A cell identifies a whole script. A session identifies a shell process.
// Keep namespaces intact, and don't turn a literal null into a reusable ID.
export function resultHandles(body: string) {
  const cellId = body.match(/\bcell[_ ]id["'=:\s]+([\w.-]+(?::[\w.-]+)*)/i)?.[1]
  const sessionId = body.match(/\bsession[_ ]id["'=:\s]+([\w.-]+(?::[\w.-]+)*)/i)?.[1]
  return {
    cellId: valid(cellId),
    sessionId: valid(sessionId),
    sessions: body.includes('"session_id"') ? printedSessions(body) : undefined
  }
}

function valid(id: string | undefined) {
  return id && id !== 'null' && id !== 'undefined' && id.length <= 256 ? id : undefined
}

// Only direct fields of printed JSON objects (or their top-level array) can
// identify parallel jobs. Quoted program output may itself mention other IDs.
function printedSessions(body: string) {
  const ids = new Set<string>()
  for (const line of body.split('\n', 256)) {
    if (!line.includes('"session_id"') || !/^\s*[[{]/.test(line)) continue
    try {
      const value = JSON.parse(line)
      for (const item of Array.isArray(value) ? value : [value]) {
        const id = item?.session_id
        if (typeof id === 'string' ? valid(id) : Number.isSafeInteger(id)) ids.add(String(id))
        if (ids.size > 128) return
      }
    } catch {
      // Incomplete output cannot prove membership in this batch.
    }
  }
  if (ids.size) return [...ids]
}
