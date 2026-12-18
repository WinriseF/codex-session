// An execution cell owns a script. Its shell process can have a separate ID.
// Read the entire identifier, never just a shared prefix such as "ab" in "ab:1".
export function resultHandles(body: string) {
  const cellId = body.match(/\bcell[_ ]id["'=:\s]+([\w.-]+(?::[\w.-]+)*)/i)?.[1]
  const sessionId = body.match(/\bsession[_ ]id["'=:\s]+([\w.-]+(?::[\w.-]+)*)/i)?.[1]
  return { cellId, sessionId }
}
