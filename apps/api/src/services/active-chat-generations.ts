const activeSessions = new Set<string>()

export function acquireChatGeneration(sessionId: string): boolean {
  if (activeSessions.has(sessionId)) return false
  activeSessions.add(sessionId)
  return true
}

export function releaseChatGeneration(sessionId: string): void {
  activeSessions.delete(sessionId)
}

export function isChatGenerationActive(sessionId: string): boolean {
  return activeSessions.has(sessionId)
}

/**
 * Atomically reserves a session for deletion. A generation that already owns the
 * session wins and deletion is rejected; later generations cannot start while the
 * deletion reservation is held.
 */
export function reserveChatSessionDeletion(sessionId: string): boolean {
  if (activeSessions.has(sessionId)) return false
  activeSessions.add(sessionId)
  return true
}
