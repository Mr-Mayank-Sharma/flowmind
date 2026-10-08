import { getAccountSnapshot, type AccountSnapshot } from "./api/core"
import type { ModelProvider, ModelSelection, ProviderCredentialStatus } from "./api/models"

export function isAccountSnapshotCurrent(snapshot: AccountSnapshot): boolean {
  const current = getAccountSnapshot()
  return snapshot.accountId !== null && snapshot.accountId === current.accountId && snapshot.epoch === current.epoch
}

export function captureProviderAccount(ownerId: string): () => boolean {
  const snapshot = getAccountSnapshot()
  return () => snapshot.accountId === ownerId && isAccountSnapshotCurrent(snapshot)
}

export function providerStatusLabel(provider: ProviderCredentialStatus & { available?: boolean }): string {
  if (provider.personalState === "unreadable") return "Personal key unreadable"
  if (provider.executionSupport === "setup-required") return "Additional setup required"
  if (provider.executionSupport === "unsupported") return "Execution unsupported"
  if (provider.source === "local") return provider.available ? "Local models installed" : "No installed local models"
  if (provider.source === "operator") return "Operator-funded access"
  if (provider.source === "personal") return "Personal key saved"
  return "Personal key required"
}

export function canUseTextProvider(provider: ModelProvider): boolean {
  if (provider.personalState === "unreadable") return false
  if (provider.executionSupport === "local") return provider.available
  return provider.executionSupport === "text" && (provider.source === "personal" || provider.source === "operator")
}

export function canManageProviderKey(provider: ProviderCredentialStatus): boolean {
  return provider.executionSupport !== "local" && (provider.executionSupport !== "unsupported" || provider.personalState !== "missing")
}

export function modelSelectionEquals(a: ModelSelection | null, b: ModelSelection | null): boolean {
  return a === b || !!a && !!b && a.modelId === b.modelId && a.providerId === b.providerId
}

export function isValidProviderKeyDraft(key: string): boolean {
  return key.length <= 4096 && !/\p{Cc}/u.test(key) && key.trim().length > 0
}
