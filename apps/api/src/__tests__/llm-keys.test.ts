import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { InferenceProviderError } from "@flowmind/llm-router"

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), installed: vi.fn(), defaultLocal: vi.fn() }))

vi.mock("@flowmind/db", () => ({ prisma: { providerCredential: {} } }))
vi.mock("../lib/config", () => ({ config: {
  ollamaBaseUrl: "http://ollama.test:11434", openaiKey: "operator-must-not-win",
  encryptionKey: "inference-unit-encryption-only", nodeEnv: "test", allowOperatorInferenceFallback: false,
} }))
vi.mock("../services/provider-credentials", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/provider-credentials")>(),
  providerCredentials: { resolve: mocks.resolve },
}))
vi.mock("@flowmind/llm-router", async (importOriginal) => ({
  ...await importOriginal<typeof import("@flowmind/llm-router")>(),
  getInstalledOllamaModels: mocks.installed,
  resolveDefaultOllamaModel: mocks.defaultLocal,
}))

import { buildLLMConfig } from "../lib/llm-keys"
import { buildLLMProvider, buildOwnerProviderFacade, resolveInferenceTarget } from "../lib/llm-factory"
import { ProviderCredentialError } from "../services/provider-credentials"

const response = (content = "answer") => new Response(JSON.stringify({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  model: "custom-model", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}), { headers: { "Content-Type": "application/json" } })

beforeEach(() => {
  vi.resetAllMocks()
  mocks.installed.mockResolvedValue([])
  mocks.defaultLocal.mockResolvedValue(null)
  mocks.resolve.mockImplementation(async (owner: string, providerId: string) =>
    providerId === "ollama" ? { providerId, source: "local" } :
      { providerId, source: "personal", apiKey: `personal-${owner}-${providerId}` })
})
afterEach(() => vi.unstubAllGlobals())

describe("selected owner configuration", () => {
  it("resolves only the selected owner's credential, never operator base keys", async () => {
    expect(await buildLLMConfig("alice", "anthropic")).toEqual({ anthropicKey: "personal-alice-anthropic" })
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("alice", "anthropic")
  })
  it("freshly resolves every call including rotation", async () => {
    mocks.resolve.mockResolvedValueOnce({ source: "personal", apiKey: "old" })
      .mockResolvedValueOnce({ source: "personal", apiKey: "rotated" })
    expect(await buildLLMConfig("alice", "openai")).toEqual({ openaiKey: "old" })
    expect(await buildLLMConfig("alice", "openai")).toEqual({ openaiKey: "rotated" })
    expect(mocks.resolve).toHaveBeenCalledTimes(2)
  })
  it("keeps local infrastructure keyless", async () => {
    expect(await buildLLMConfig("alice", "ollama")).toEqual({ ollamaBaseUrl: "http://ollama.test:11434" })
  })
  it("does not convert remote media credentials into text credentials", async () => {
    await expect(buildLLMConfig("alice", "huggingface-inference"))
      .rejects.toMatchObject({ code: "UNSUPPORTED_PROVIDER" })
  })
})

describe("strict inference targets", () => {
  it("honors an explicit custom cloud target without local probing", async () => {
    expect(await resolveInferenceTarget({ provider: "anthropic", model: "custom-cloud-model" }))
      .toEqual({ provider: "anthropic", model: "custom-cloud-model" })
    expect(mocks.installed).not.toHaveBeenCalled()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })
  it("supports a unique exact legacy catalog model", async () => {
    expect(await resolveInferenceTarget({ model: "gpt-4o" })).toEqual({ provider: "openai", model: "gpt-4o" })
  })
  it("rejects a local/cloud collision instead of guessing by model family", async () => {
    mocks.installed.mockResolvedValue(["gpt-4o"])
    await expect(resolveInferenceTarget({ model: "gpt-4o" })).rejects.toMatchObject({ code: "AMBIGUOUS_MODEL" })
    expect(mocks.resolve).not.toHaveBeenCalled()
  })
  it("rejects unknown family-like models rather than first-provider fallback", async () => {
    await expect(resolveInferenceTarget({ model: "gpt-not-in-catalog" }))
      .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" })
  })
  it("uses only an installed local default, never a cloud key or ghost tinyllama", async () => {
    await expect(resolveInferenceTarget({})).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" })
    mocks.defaultLocal.mockResolvedValue("qwen2.5:7b")
    expect(await resolveInferenceTarget({})).toEqual({ provider: "ollama", model: "qwen2.5:7b" })
    expect(mocks.resolve).not.toHaveBeenCalled()
  })
  it("accepts canonical local :latest but does not substitute another variant", async () => {
    mocks.installed.mockResolvedValue(["llama3.2:3b", "qwen2.5:latest"])
    await expect(resolveInferenceTarget({ provider: "ollama", model: "llama3.2" }))
      .rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" })
    expect(await resolveInferenceTarget({ provider: "ollama", model: "qwen2.5" }))
      .toEqual({ provider: "ollama", model: "qwen2.5:latest" })
  })
  it.each(["cloudflare", "azure-openai", "aws-bedrock", "github-copilot", "huggingface-inference", "unknown"])("rejects unsupported text setup %s before credentials or dispatch", async (provider) => {
      await expect(resolveInferenceTarget({ provider, model: "custom" }))
        .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" })
      expect(mocks.resolve).not.toHaveBeenCalled()
    })
  it.each(["", "\nsecret", "x".repeat(257)])("rejects malformed model inputs", async (model) => {
    await expect(resolveInferenceTarget({ provider: "openai", model })).rejects.toMatchObject({ code: "INVALID_REQUEST" })
  })
})

describe("fresh actor-bound outbound inference", () => {
  it("creates facades without acquiring credentials or serializing keys", () => {
    const facade = buildLLMProvider("alice")
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(JSON.stringify(facade)).toBe("{}")
  })
  it("interleaves two owners using their actual outbound authorization headers", async () => {
    const fetch = vi.fn(async () => response())
    vi.stubGlobal("fetch", fetch)
    const alice = buildLLMProvider("alice")
    const bob = buildLLMProvider("bob")
    const request = { provider: "openai", model: "custom-model", messages: [{ role: "user", content: "hi" }] }
    await Promise.all([alice.complete(request), bob.complete(request)])
    await alice.complete(request)
    expect(fetch.mock.calls.map((call) => new Headers((call as unknown as [string, RequestInit])[1].headers).get("authorization")))
      .toEqual(["Bearer personal-alice-openai", "Bearer personal-bob-openai", "Bearer personal-alice-openai"])
    expect(mocks.resolve.mock.calls).toEqual([["alice", "openai"], ["bob", "openai"], ["alice", "openai"]])
  })
  it("uses rotation on the next HTTP call and denies deleted credentials without HTTP", async () => {
    const fetch = vi.fn(async () => response())
    vi.stubGlobal("fetch", fetch)
    mocks.resolve.mockResolvedValueOnce({ source: "personal", apiKey: "old" })
      .mockResolvedValueOnce({ source: "personal", apiKey: "new" })
      .mockRejectedValueOnce(new ProviderCredentialError("MISSING_CREDENTIAL"))
    const facade = buildLLMProvider("alice")
    const request = { provider: "openai", model: "custom-model", messages: [] }
    await facade.complete(request)
    await facade.complete(request)
    await expect(facade.complete(request)).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.map((call) => new Headers((call as unknown as [string, RequestInit])[1].headers).get("authorization")))
      .toEqual(["Bearer old", "Bearer new"])
  })
  it("fails closed for corruption and never dispatches another provider", async () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    mocks.resolve.mockRejectedValueOnce(new ProviderCredentialError("UNREADABLE_CREDENTIAL"))
    await expect(buildLLMProvider("alice").complete({ provider: "openai", model: "custom", messages: [] }))
      .rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    expect(fetch).not.toHaveBeenCalled()
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("alice", "openai")
  })
  it("sanitizes provider secret-echo errors without retaining the cause or retrying", async () => {
    const fetch = vi.fn(async () => new Response("echo personal-alice-openai", { status: 401 }))
    vi.stubGlobal("fetch", fetch)
    const error = await buildLLMProvider("alice").complete({ provider: "openai", model: "custom", messages: [] }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(InferenceProviderError)
    expect(String(error)).not.toContain("personal-alice-openai")
    expect(error).not.toHaveProperty("cause")
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it("keeps a selected agent facade bound and reacquires its key per iteration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response()))
    const facade = buildOwnerProviderFacade("alice", { provider: "openai", model: "custom-model" })
    await facade.complete({ model: "custom-model", messages: [] })
    await facade.complete({ model: "custom-model", messages: [] })
    await expect(facade.complete({ provider: "anthropic", model: "custom-model", messages: [] }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(mocks.resolve.mock.calls).toEqual([["alice", "openai"], ["alice", "openai"]])
  })
  it("snapshots its selected target without retaining mutable caller state", async () => {
    const fetch = vi.fn(async () => response())
    vi.stubGlobal("fetch", fetch)
    const target = { provider: "openai", model: "custom-model" }
    const facade = buildOwnerProviderFacade("alice", target)
    target.provider = "anthropic"
    target.model = "changed-model"
    await facade.complete({ messages: [] })
    expect(facade.id).toBe("openai")
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("alice", "openai")
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://api.openai.com/v1/chat/completions")
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "custom-model" })
  })
  it("preserves a safe credential failure when a stream error consumer throws", async () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    mocks.resolve.mockRejectedValueOnce(new ProviderCredentialError("MISSING_CREDENTIAL"))
    const onError = vi.fn(() => { throw new Error("consumer echoed personal-alice-openai") })
    const facade = buildOwnerProviderFacade("alice", { provider: "openai", model: "custom-model" })
    const error = await facade.stream({ messages: [] }, { onError }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(ProviderCredentialError)
    expect(error).toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(String(error)).not.toContain("personal-alice-openai")
    expect(onError).toHaveBeenCalledExactlyOnceWith(error)
    expect(fetch).not.toHaveBeenCalled()
  })
  it("rejects invalid roles and empty completions instead of successful error strings", async () => {
    const fetch = vi.fn(async () => response(" "))
    vi.stubGlobal("fetch", fetch)
    const facade = buildLLMProvider("alice")
    await expect(facade.complete({ provider: "openai", model: "custom", messages: [{ role: "other", content: "hi" }] }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(fetch).not.toHaveBeenCalled()
    await expect(facade.complete({ provider: "openai", model: "custom", messages: [] }))
      .rejects.toMatchObject({ code: "EMPTY_RESPONSE" })
  })
})
