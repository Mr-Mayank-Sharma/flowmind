import { beforeEach, describe, expect, it, vi } from "vitest"
import { decrypt, encrypt } from "../lib/crypto"
import { providerRegistry } from "@flowmind/provider-registry"
import {
  ProviderCredentialService,
  providerKeyInputSchema,
  type ProviderCredentialPolicy,
} from "../services/provider-credentials"

vi.mock("@flowmind/db", () => ({ prisma: { providerCredential: {} } }))
vi.mock("../lib/config", () => ({ config: {
  encryptionKey: "provider-unit-test-encryption-only",
  nodeEnv: "test",
  allowOperatorInferenceFallback: false,
} }))

type Store = ConstructorParameters<typeof ProviderCredentialService>[0]
const identity = (userId: string, provider: string) => JSON.stringify([userId, provider])

function fixture(policy: ProviderCredentialPolicy = { allowOperatorFallback: false, operatorKeys: {} }) {
  const rows = new Map<string, { userId: string; provider: string; encryptedValue: string }>()
  const store = {
    findUnique: vi.fn(async (input: Parameters<Store["findUnique"]>[0]) =>
      rows.get(identity(input.where.userId_provider.userId, input.where.userId_provider.provider)) ?? null),
    findMany: vi.fn(async (input: Parameters<Store["findMany"]>[0]) =>
      [...rows.values()].filter((row) => row.userId === input.where.userId && input.where.provider.in.includes(row.provider))),
    upsert: vi.fn(async (input: Parameters<Store["upsert"]>[0]) => {
      const key = identity(input.where.userId_provider.userId, input.where.userId_provider.provider)
      const existing = rows.get(key)
      rows.set(key, existing ? { ...existing, ...input.update } : input.create)
    }),
    deleteMany: vi.fn(async (input: Parameters<Store["deleteMany"]>[0]) => ({
      count: rows.delete(identity(input.where.userId, input.where.provider)) ? 1 : 0,
    })),
  } satisfies Store
  return { rows, store, service: new ProviderCredentialService(store, () => policy) }
}

beforeEach(() => vi.clearAllMocks())

describe("owner-scoped provider credential management", () => {
  it("encrypts, normalizes and upserts only the owner/provider composite", async () => {
    const { rows, store, service } = fixture()
    await service.save("alice", "openai", "  personal-A  ")
    const row = rows.get(identity("alice", "openai"))!
    expect(row.encryptedValue).not.toContain("personal-A")
    expect(decrypt(row.encryptedValue)).toBe("personal-A")
    expect(store.upsert).toHaveBeenCalledWith({
      where: { userId_provider: { userId: "alice", provider: "openai" } },
      create: { userId: "alice", provider: "openai", encryptedValue: row.encryptedValue },
      update: { encryptedValue: row.encryptedValue },
    })
  })

  it("interleaves two owners without read-order/global contamination", async () => {
    const { service } = fixture()
    await Promise.all([service.save("alice", "openai", "personal-A"), service.save("bob", "openai", "personal-B")])
    const [bob, alice] = await Promise.all([service.resolve("bob", "openai"), service.resolve("alice", "openai")])
    expect(bob).toMatchObject({ source: "personal", apiKey: "personal-B" })
    expect(alice).toMatchObject({ source: "personal", apiKey: "personal-A" })
    await service.status("alice")
    await service.status("bob")
    expect(await service.resolve("alice", "openai")).toMatchObject({ apiKey: "personal-A" })
  })

  it("rotates only one owner's key and resolves afresh on every call", async () => {
    const { service, store } = fixture()
    await service.save("alice", "openai", "first-A")
    await service.save("bob", "openai", "stable-B")
    expect(await service.resolve("alice", "openai")).toMatchObject({ apiKey: "first-A" })
    await service.save("alice", "openai", "second-A")
    expect(await service.resolve("alice", "openai")).toMatchObject({ apiKey: "second-A" })
    expect(await service.resolve("bob", "openai")).toMatchObject({ apiKey: "stable-B" })
    expect(store.findUnique).toHaveBeenCalledTimes(3)
  })

  it("deletes idempotently without deleting another owner's key", async () => {
    const { service, store } = fixture()
    await service.save("alice", "openai", "personal-A")
    await service.save("bob", "openai", "personal-B")
    await service.remove("alice", "openai")
    await service.remove("alice", "openai")
    await expect(service.resolve("alice", "openai")).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(await service.resolve("bob", "openai")).toMatchObject({ apiKey: "personal-B" })
    expect(store.deleteMany).toHaveBeenCalledWith({ where: { userId: "alice", provider: "openai" } })
  })

  it.each(["", "   ", "key\n", "key\r", "key\t", "key\u007f", "key\u0085", "x".repeat(4097)])(
    "rejects empty/control/oversize input before encrypting",
    async (key) => {
      const { service, store } = fixture()
      await expect(service.save("alice", "openai", key)).rejects.toMatchObject({ code: "INVALID_CREDENTIAL" })
      expect(store.upsert).not.toHaveBeenCalled()
      expect(providerKeyInputSchema.safeParse({ providerId: "openai", apiKey: key }).success).toBe(false)
    },
  )

  it.each(["unknown", "smtp", "ollama", "github-copilot"])("rejects writes for non-key provider %s", async (providerId) => {
    const { service, store } = fixture()
    await expect(service.save("alice", providerId, "personal-key")).rejects.toMatchObject({
      code: providerId === "unknown" || providerId === "smtp" ? "UNKNOWN_PROVIDER" : "NOT_API_KEY_PROVIDER",
    })
    expect(store.upsert).not.toHaveBeenCalled()
  })

  it("keeps saved unsupported API-key rows removable without implying execution support", async () => {
    const { service } = fixture()
    await service.save("alice", "aws-bedrock", "unsupported-setup-key")
    expect((await service.status("alice")).find((row) => row.providerId === "aws-bedrock")).toMatchObject({
      personalState: "configured", source: "personal", executionSupport: "setup-required",
    })
    await expect(service.resolve("alice", "aws-bedrock")).rejects.toMatchObject({ code: "UNSUPPORTED_PROVIDER" })
    await service.remove("alice", "aws-bedrock")
  })

  it("returns secret-free status for one owner and never reads SMTP rows", async () => {
    const { service, rows, store } = fixture()
    await service.save("alice", "openai", "unique-secret-A")
    rows.set(identity("alice", "smtp"), { userId: "alice", provider: "smtp", encryptedValue: "not-inference-ciphertext" })
    const status = await service.status("alice")
    expect(status.find((row) => row.providerId === "openai")).toMatchObject({ personalState: "configured", hasKey: true })
    expect((await service.status("bob")).find((row) => row.providerId === "openai")).toMatchObject({ personalState: "missing", hasKey: false })
    const serialized = JSON.stringify(status)
    expect(serialized).not.toContain("unique-secret-A")
    expect(serialized).not.toContain(rows.get(identity("alice", "openai"))!.encryptedValue)
    expect(serialized).not.toContain("encryptedValue")
    expect(store.findMany.mock.calls[0]![0].where.provider.in).not.toContain("smtp")
    expect(providerRegistry).not.toHaveProperty("getApiKey")
    expect(providerRegistry).not.toHaveProperty("setApiKey")
  })

  it("sanitizes persistence failures without retaining their causes", async () => {
    const { service, store } = fixture()
    store.upsert.mockRejectedValueOnce(new Error("provider echoed unique-secret-A"))
    const error = await service.save("alice", "openai", "unique-secret-A").catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "CREDENTIAL_STORAGE_UNAVAILABLE" })
    expect(String(error)).not.toContain("unique-secret-A")
    expect(error).not.toHaveProperty("cause")
  })
})

describe("explicit operator fallback policy", () => {
  it("denies an operator key by default and does not report it as a personal key", async () => {
    const { service } = fixture({ allowOperatorFallback: false, operatorKeys: { openai: "operator-secret" } })
    await expect(service.resolve("alice", "openai")).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect((await service.status("alice")).find((row) => row.providerId === "openai")).toMatchObject({
      source: "none", personalState: "missing", hasKey: false, operatorFallbackEnabled: false,
    })
  })

  it("uses operator keys only when enabled and the personal row is absent", async () => {
    const { service } = fixture({ allowOperatorFallback: true, operatorKeys: { openai: "operator-secret" } })
    expect(await service.resolve("alice", "openai")).toMatchObject({ source: "operator", apiKey: "operator-secret" })
    await service.save("alice", "openai", "personal-secret")
    expect(await service.resolve("alice", "openai")).toMatchObject({ source: "personal", apiKey: "personal-secret" })
    await service.remove("alice", "openai")
    expect(await service.resolve("alice", "openai")).toMatchObject({ source: "operator", apiKey: "operator-secret" })
    expect((await service.status("alice")).find((row) => row.providerId === "openai")).toMatchObject({
      source: "operator", personalState: "missing", hasKey: false, operatorFallbackEnabled: true,
    })
  })

  it.each(["corrupted-value", encrypt(""), encrypt("malformed\nkey")])("fails closed for unreadable personal rows", async (encryptedValue) => {
    const { service, rows } = fixture({ allowOperatorFallback: true, operatorKeys: { openai: "operator-secret" } })
    rows.set(identity("alice", "openai"), { userId: "alice", provider: "openai", encryptedValue })
    await expect(service.resolve("alice", "openai")).rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    expect((await service.status("alice")).find((row) => row.providerId === "openai")).toMatchObject({
      personalState: "unreadable", source: "none", hasKey: false,
    })
  })

  it("keeps Ollama keyless while remote HF resolves an owner key", async () => {
    const { service, store } = fixture({ allowOperatorFallback: false, operatorKeys: { "huggingface-inference": "operator-HF" } })
    expect(await service.resolve("alice", "ollama")).toEqual({ providerId: "ollama", source: "local" })
    expect(store.findUnique).not.toHaveBeenCalled()
    await expect(service.resolve("alice", "huggingface-inference")).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    await service.save("alice", "huggingface-inference", "personal-HF")
    expect(await service.resolve("alice", "huggingface-inference")).toMatchObject({ source: "personal", apiKey: "personal-HF" })
  })

  it("rejects an invalid owner and unsafe operator credentials without provider queries", async () => {
    const { service, store } = fixture({ allowOperatorFallback: true, operatorKeys: { openai: "operator\nsecret" } })
    await expect(service.resolve("", "openai")).rejects.toMatchObject({ code: "INVALID_OWNER" })
    expect(store.findUnique).not.toHaveBeenCalled()
    await expect(service.resolve("alice", "openai")).rejects.toMatchObject({ code: "INVALID_OPERATOR_CREDENTIAL" })
  })
})
