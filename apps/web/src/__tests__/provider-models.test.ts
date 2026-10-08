import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ModelProvider } from "@/lib/api/models"

const account = vi.hoisted(() => ({ snapshot: { accountId: "alice" as string | null, epoch: 1 } }))
vi.mock("@/lib/api/core", () => ({ getAccountSnapshot: () => ({ ...account.snapshot }) }))

import { canManageProviderKey, canUseTextProvider, captureProviderAccount, isAccountSnapshotCurrent, isValidProviderKeyDraft, modelSelectionEquals, providerStatusLabel } from "@/lib/provider-models"

const provider = (overrides: Partial<ModelProvider> = {}): ModelProvider => ({
  id: "openai", providerId: "openai", name: "OpenAI", available: false, modelCount: 3,
  personalState: "missing", source: "none", executionSupport: "text", hasKey: false, operatorFallbackEnabled: false, ...overrides,
})

beforeEach(() => { account.snapshot = { accountId: "alice", epoch: 1 } })

describe("owner-scoped provider presentation", () => {
  it("distinguishes personal configuration from operator-funded access without claiming live verification", () => {
    const personal = provider({ personalState: "configured", source: "personal", hasKey: true })
    const operator = provider({ source: "operator", operatorFallbackEnabled: true })
    expect(providerStatusLabel(personal)).toBe("Personal key saved")
    expect(providerStatusLabel(operator)).toBe("Operator-funded access")
    expect(providerStatusLabel(provider())).toBe("Personal key required")
    expect(canUseTextProvider(personal)).toBe(true)
    expect(canUseTextProvider(operator)).toBe(true)
    expect(canUseTextProvider(provider())).toBe(false)
  })

  it("fails closed for unreadable credentials, remote media, setup-only and unsupported providers", () => {
    for (const executionSupport of ["media", "setup-required", "unsupported"] as const) {
      expect(canUseTextProvider(provider({ executionSupport, source: "personal", personalState: "configured", hasKey: true }))).toBe(false)
    }
    const unreadable = provider({ personalState: "unreadable", source: "operator", operatorFallbackEnabled: true })
    expect(canUseTextProvider(unreadable)).toBe(false)
    expect(providerStatusLabel(unreadable)).toBe("Personal key unreadable")
    expect(providerStatusLabel(provider({ executionSupport: "setup-required", source: "personal" }))).toBe("Additional setup required")
    expect(providerStatusLabel(provider({ executionSupport: "unsupported" }))).toBe("Execution unsupported")
  })

  it("does not treat keyless local metadata as proof that models are installed", () => {
    const local = provider({ executionSupport: "local", source: "local" })
    expect(canUseTextProvider(local)).toBe(false)
    expect(providerStatusLabel(local)).toBe("No installed local models")
    expect(canUseTextProvider({ ...local, available: true })).toBe(true)
    expect(providerStatusLabel({ ...local, available: true })).toBe("Local models installed")
    expect(canManageProviderKey(local)).toBe(false)
    expect(canManageProviderKey(provider({ executionSupport: "unsupported" }))).toBe(false)
    expect(canManageProviderKey(provider({ executionSupport: "media" }))).toBe(true)
    expect(canManageProviderKey(provider({ executionSupport: "setup-required" }))).toBe(true)
  })

  it("uses provider and model as the selection identity, never a colliding bare model name", () => {
    const selected = { modelId: "same-model", providerId: "openai" }
    expect(modelSelectionEquals(selected, { ...selected })).toBe(true)
    expect(modelSelectionEquals(selected, { ...selected, providerId: "groq" })).toBe(false)
    expect(modelSelectionEquals(selected, null)).toBe(false)
    expect(modelSelectionEquals(null, null)).toBe(true)
  })

  it("keeps existing unsupported API-key rows manageable without enabling their execution", () => {
    for (const personalState of ["configured", "unreadable"] as const) {
      const unsupported = provider({ executionSupport: "unsupported", personalState })
      expect(canManageProviderKey(unsupported)).toBe(true)
      expect(canUseTextProvider(unsupported)).toBe(false)
      expect(providerStatusLabel(unsupported)).toBe(personalState === "unreadable" ? "Personal key unreadable" : "Execution unsupported")
    }
  })
})

describe("ephemeral provider account guards", () => {
  it("rejects an old owner's results immediately, before React owner state catches up", () => {
    const current = captureProviderAccount("alice")
    expect(current()).toBe(true)
    account.snapshot.accountId = "bob"
    expect(current()).toBe(false)
    expect(captureProviderAccount("alice")()).toBe(false)
    expect(captureProviderAccount("bob")()).toBe(true)
  })

  it("rejects results across logout and reauthentication as the same account", () => {
    const current = captureProviderAccount("alice")
    const snapshot = { ...account.snapshot }
    account.snapshot.epoch++
    expect(current()).toBe(false)
    expect(isAccountSnapshotCurrent(snapshot)).toBe(false)
    account.snapshot.accountId = null
    expect(captureProviderAccount("alice")()).toBe(false)
    expect(isAccountSnapshotCurrent({ ...account.snapshot })).toBe(false)
  })

  it("keeps same-account token refresh independent of the provider status guard", () => {
    const current = captureProviderAccount("alice")
    account.snapshot = { accountId: "alice", epoch: 1 }
    expect(current()).toBe(true)
  })
})

describe("personal key draft validation", () => {
  it.each(["", "   ", "key\n", "key\u0085", "key\u0000", "x".repeat(4097)])("rejects invalid draft %j", draft => {
    expect(isValidProviderKeyDraft(draft)).toBe(false)
  })
  it("accepts bounded nonempty keys without inventing provider-specific formats", () => {
    expect(isValidProviderKeyDraft(" custom-secret ")).toBe(true)
    expect(isValidProviderKeyDraft("x".repeat(4096))).toBe(true)
  })
})
