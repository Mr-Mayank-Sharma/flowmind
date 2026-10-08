import type { AuthenticatedOwnerContext } from "../types"

export function makeOwnerContext(ownerId = "owner-a"): AuthenticatedOwnerContext {
  return {
    ownerId,
    workspace: { ownerId, id: `${ownerId}-workspace` },
    capability: { ownerId, id: `${ownerId}-capability` },
    policy: { ownerId, id: `${ownerId}-policy` },
    session: { ownerId, id: `${ownerId}-session` },
  }
}
