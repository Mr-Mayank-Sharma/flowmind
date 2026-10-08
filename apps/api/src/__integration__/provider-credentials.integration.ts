import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { decrypt } from "../lib/crypto"
import { closeRedis } from "../lib/redis"
import { ProviderCredentialService } from "../services/provider-credentials"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"
import { buildLLMProvider, buildOwnerProviderFacade } from "../lib/llm-factory"
import { runAgentLoop } from "@flowmind/llm-router"

const statusSchema = z.array(z.object({
  providerId: z.string(),
  personalState: z.enum(["missing", "configured", "unreadable"]),
  source: z.enum(["personal", "operator", "local", "none"]),
  executionSupport: z.enum(["text", "media", "local", "setup-required", "unsupported"]),
  hasKey: z.boolean(),
  operatorFallbackEnabled: z.boolean(),
}).strict())
const successSchema = z.object({ success: z.literal(true) }).strict()
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let aliceToken: string
let bobToken: string

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => {
  identities = await createIdentityFixture()
  aliceToken = (await login(server, identities.alice.email, identities.password)).token
  bobToken = (await login(server, identities.bob.email, identities.password)).token
})
afterEach(async () => { vi.restoreAllMocks(); await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

const save = (token: string, apiKey: string, providerId = "openai") => rpc(server, "toolsV2.setProviderKey", {
  method: "POST", token, input: { providerId, apiKey },
})
const remove = (token: string, providerId = "openai") => rpc(server, "toolsV2.removeProviderKey", {
  method: "POST", token, input: { providerId },
})
async function status(token: string, providerId = "openai") {
  const response = await rpc(server, "toolsV2.getProviderKeys", { token })
  return { response, provider: rpcData(response, statusSchema).find((row) => row.providerId === providerId)! }
}

describe("provider credential owner boundaries with encrypted persistence", () => {
  it("keeps Alice's save/status out of Bob's status and response", async () => {
    const key = `fixture-A-${identities.fixtureId}`
    rpcData(await save(aliceToken, `  ${key}  `), successSchema)
    const [alice, bob] = await Promise.all([status(aliceToken), status(bobToken)])
    expect(alice.provider).toMatchObject({ personalState: "configured", source: "personal", hasKey: true })
    expect(bob.provider).toMatchObject({ personalState: "missing", source: "none", hasKey: false })
    expect(alice.response.body).not.toContain(key)
    expect(bob.response.body).not.toContain(key)
    const row = await prisma.providerCredential.findUniqueOrThrow({
      where: { userId_provider: { userId: identities.alice.id, provider: "openai" } },
    })
    expect(row.encryptedValue).not.toContain(key)
    expect(decrypt(row.encryptedValue)).toBe(key)
    expect(alice.response.body).not.toContain(row.encryptedValue)
    expect(await prisma.providerCredential.count({ where: { userId: identities.bob.id } })).toBe(0)
  })

  it("rotates/deletes only the caller's row and keeps the other owner's ciphertext unchanged", async () => {
    rpcData(await save(aliceToken, "fixture-A-first"), successSchema)
    rpcData(await save(bobToken, "fixture-B-stable"), successSchema)
    const bobBefore = await prisma.providerCredential.findUniqueOrThrow({
      where: { userId_provider: { userId: identities.bob.id, provider: "openai" } },
    })
    rpcData(await save(aliceToken, "fixture-A-second"), successSchema)
    const resolver = new ProviderCredentialService(prisma.providerCredential, () => ({ allowOperatorFallback: false, operatorKeys: {} }))
    expect(await resolver.resolve(identities.alice.id, "openai")).toMatchObject({ apiKey: "fixture-A-second" })
    rpcData(await remove(aliceToken), successSchema)
    rpcData(await remove(aliceToken), successSchema)
    expect((await status(aliceToken)).provider).toMatchObject({ personalState: "missing", source: "none" })
    expect((await status(bobToken)).provider).toMatchObject({ personalState: "configured", source: "personal" })
    const bobAfter = await prisma.providerCredential.findUniqueOrThrow({
      where: { userId_provider: { userId: identities.bob.id, provider: "openai" } },
    })
    expect(bobAfter.encryptedValue).toBe(bobBefore.encryptedValue)
  })

  it("reads durable owner status after API server and service recreation without key seeding", async () => {
    rpcData(await save(aliceToken, "fixture-A-persisted"), successSchema)
    await server.close()
    server = await createIntegrationServer()
    expect((await status(aliceToken)).provider).toMatchObject({ personalState: "configured", source: "personal" })
    expect((await status(bobToken)).provider).toMatchObject({ personalState: "missing", source: "none" })
    const freshResolver = new ProviderCredentialService(prisma.providerCredential, () => ({ allowOperatorFallback: false, operatorKeys: {} }))
    expect(await freshResolver.resolve(identities.alice.id, "openai")).toMatchObject({ apiKey: "fixture-A-persisted" })
    await expect(freshResolver.resolve(identities.bob.id, "openai")).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
  })

  it("rejects empty/control/oversize/unknown/OAuth/local keys and owner spoofing without writes", async () => {
    const invalidInputs = [
      { providerId: "openai", apiKey: "" },
      { providerId: "openai", apiKey: " " },
      { providerId: "openai", apiKey: "fixture-key\n" },
      { providerId: "openai", apiKey: "x".repeat(4097) },
      { providerId: "unknown", apiKey: "fixture-key" },
      { providerId: "ollama", apiKey: "fixture-key" },
      { providerId: "github-copilot", apiKey: "fixture-key" },
      { providerId: "openai", apiKey: "fixture-key", userId: identities.bob.id },
    ]
    for (const input of invalidInputs) {
      const response = await rpc(server, "toolsV2.setProviderKey", { method: "POST", token: aliceToken, input })
      expect(response.statusCode).toBe(input.providerId === "unknown" ? 404 : 400)
      expect(response.body).not.toContain("fixture-key")
    }
    const spoofedDelete = await rpc(server, "toolsV2.removeProviderKey", {
      method: "POST", token: aliceToken, input: { providerId: "openai", userId: identities.bob.id },
    })
    expect(spoofedDelete.statusCode).toBe(400)
    expect(await prisma.providerCredential.count({ where: { userId: { in: [identities.alice.id, identities.bob.id] } } })).toBe(0)
  })

  it("protects all key operations from unauthenticated access", async () => {
    const options = { method: "POST" as const, input: { providerId: "openai", apiKey: "fixture-key" } }
    expect((await rpc(server, "toolsV2.setProviderKey", options)).statusCode).toBe(401)
    expect((await rpc(server, "toolsV2.removeProviderKey", { method: "POST", input: { providerId: "openai" } })).statusCode).toBe(401)
    expect((await rpc(server, "toolsV2.getProviderKeys")).statusCode).toBe(401)
  })

  it("does not decrypt SMTP and fails closed on corrupted personal ciphertext despite operator opt-in", async () => {
    await prisma.providerCredential.createMany({ data: [
      { userId: identities.alice.id, provider: "openai", encryptedValue: "invalid-provider-ciphertext" },
      { userId: identities.alice.id, provider: "smtp", encryptedValue: "not-an-inference-credential" },
    ] })
    expect((await status(aliceToken)).provider).toMatchObject({ personalState: "unreadable", source: "none", hasKey: false })
    const optedInResolver = new ProviderCredentialService(prisma.providerCredential, () => ({
      allowOperatorFallback: true, operatorKeys: { openai: "fixture-operator-only" },
    }))
    await expect(optedInResolver.resolve(identities.alice.id, "openai")).rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    expect(await optedInResolver.resolve(identities.bob.id, "openai")).toMatchObject({ source: "operator", apiKey: "fixture-operator-only" })
    rpcData(await remove(aliceToken), successSchema)
    expect(await optedInResolver.resolve(identities.alice.id, "openai")).toMatchObject({ source: "operator", apiKey: "fixture-operator-only" })
    expect((await optedInResolver.status(identities.alice.id)).find((row) => row.providerId === "openai")).toMatchObject({
      source: "operator", hasKey: false, operatorFallbackEnabled: true,
    })
    expect(await prisma.providerCredential.count({ where: { userId: identities.alice.id, provider: "smtp" } })).toBe(1)
  })

  it("reports per-owner eligibility from models.getProviders rather than operator environment availability", async () => {
    rpcData(await save(aliceToken, "fixture-personal-A"), successSchema)
    const network = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ models: [{ name: "fixture-local:latest" }] })))
    const providerSchema = z.array(z.object({ id: z.string(), available: z.boolean(), source: z.string(), personalState: z.string() }))
    const alice = rpcData(await rpc(server, "models.getProviders", { token: aliceToken }), providerSchema)
    const bob = rpcData(await rpc(server, "models.getProviders", { token: bobToken }), providerSchema)
    expect(alice.find((row) => row.id === "openai")).toMatchObject({ available: true, source: "personal" })
    expect(bob.find((row) => row.id === "openai")).toMatchObject({ available: false, source: "none" })
    expect(alice.find((row) => row.id === "ollama")).toMatchObject({ available: true, source: "local" })
    expect(network).toHaveBeenCalledTimes(2)
    for (const [url] of network.mock.calls) expect(String(url)).toContain("/api/tags")
  })

  it("distinguishes remote HF credentials and unsupported setup from keyless local providers", async () => {
    rpcData(await save(aliceToken, "fixture-personal-HF", "huggingface-inference"), successSchema)
    expect((await status(aliceToken, "huggingface-inference")).provider).toMatchObject({ personalState: "configured", executionSupport: "media" })
    expect((await status(bobToken, "huggingface-inference")).provider).toMatchObject({ personalState: "missing", executionSupport: "media" })
    expect((await status(aliceToken, "ollama")).provider).toMatchObject({ hasKey: false, source: "local", executionSupport: "local" })
    rpcData(await save(aliceToken, "fixture-unsupported-setup", "azure-openai"), successSchema)
    expect((await status(aliceToken, "azure-openai")).provider).toMatchObject({ personalState: "configured", executionSupport: "setup-required" })
    rpcData(await remove(aliceToken, "azure-openai"), successSchema)
  })

  it("interleaves real encrypted owners at the actual outbound HTTP boundary", async () => {
    rpcData(await save(aliceToken, "fixture-dispatch-A"), successSchema)
    rpcData(await save(bobToken, "fixture-dispatch-B"), successSchema)
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      model: "custom-model", choices: [{ message: { role: "assistant", content: "fixture answer" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })))
    const request = { provider: "openai", model: "custom-model", messages: [{ role: "user", content: "hello" }] }
    const alice = buildLLMProvider(identities.alice.id)
    const bob = buildLLMProvider(identities.bob.id)
    await Promise.all([alice.complete(request), bob.complete(request)])
    rpcData(await save(aliceToken, "fixture-dispatch-A-rotated"), successSchema)
    await alice.complete(request)
    await bob.complete(request)
    const authorization = network.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))
    expect(authorization.slice(0, 2).sort()).toEqual(["Bearer fixture-dispatch-A", "Bearer fixture-dispatch-B"])
    expect(authorization.slice(2)).toEqual(["Bearer fixture-dispatch-A-rotated", "Bearer fixture-dispatch-B"])
    for (const [url] of network.mock.calls) expect(String(url)).toBe("https://api.openai.com/v1/chat/completions")
    rpcData(await remove(aliceToken), successSchema)
    await expect(alice.complete(request)).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(network).toHaveBeenCalledTimes(4)
    expect((await status(bobToken)).provider.hasKey).toBe(true)
  })

  it.each(["rotate", "remove"])("applies committed %s before the next actual agent inference step", async (operation) => {
    rpcData(await save(aliceToken, "fixture-agent-first"), successSchema)
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      model: "custom-model", choices: [{ message: { role: "assistant", content: "FINAL_ANSWER: fixture finished" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })))
    network.mockResolvedValueOnce(new Response(JSON.stringify({
      model: "custom-model", choices: [{ message: { role: "assistant", content: "CALL_TOOL: change_key({})" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })))
    const onStep = vi.fn()
    const run = runAgentLoop({
      provider: buildOwnerProviderFacade(identities.alice.id, { provider: "openai", model: "custom-model" }),
      model: "custom-model", systemPrompt: "fixture", userMessage: "fixture", maxIterations: 3, onStep,
      tools: [{ name: "change_key", description: "fixture mutation", parameters: { type: "object", properties: {} },
        async execute() {
          rpcData(operation === "rotate" ? await save(aliceToken, "fixture-agent-rotated") : await remove(aliceToken), successSchema)
          return "fixture mutation completed"
        },
      }],
    })
    if (operation === "rotate") {
      expect(await run).toMatchObject({ response: "fixture finished", iterations: 2 })
      expect(network.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")))
        .toEqual(["Bearer fixture-agent-first", "Bearer fixture-agent-rotated"])
    } else {
      await expect(run).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
      expect(network).toHaveBeenCalledTimes(1)
      expect(onStep).toHaveBeenCalledWith(expect.objectContaining({ type: "error", content: expect.stringContaining("Add a personal API key") }))
    }
    expect(JSON.stringify(onStep.mock.calls)).not.toContain("fixture-agent-first")
    expect(JSON.stringify(onStep.mock.calls)).not.toContain("fixture-agent-rotated")
  })

  it.each([
    { id: "openai", header: "authorization", url: "https://api.openai.com/v1/chat/completions" },
    { id: "groq", header: "authorization", url: "https://api.groq.com/openai/v1/chat/completions" },
    { id: "anthropic", header: "x-api-key", url: "https://api.anthropic.com/v1/messages" },
    { id: "google", header: "x-goog-api-key", url: "https://generativelanguage.googleapis.com/v1beta/models/custom-model:generateContent" },
  ])("keeps $id complete/stream credentials fresh and owner-local at the outbound boundary", async (provider) => {
    const aliceKey = `fixture-${provider.id}-A`, bobKey = `fixture-${provider.id}-B`
    rpcData(await save(aliceToken, aliceKey, provider.id), successSchema)
    rpcData(await save(bobToken, bobKey, provider.id), successSchema)
    const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const input = z.object({ stream: z.boolean().optional() }).parse(JSON.parse(String(init?.body)))
      const streaming = input.stream || String(url).includes("streamGenerateContent")
      if (provider.id === "anthropic") {
        const data = { model: "custom-model", content: [{ type: "text", text: "fixture answer" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }
        return new Response(streaming ? sse({ type: "content_block_delta", delta: { type: "text_delta", text: "fixture answer" } }) +
          sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: data.usage }) + sse({ type: "message_stop" }) : JSON.stringify(data))
      }
      if (provider.id === "google") {
        const data = { candidates: [{ content: { parts: [{ text: "fixture answer" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }
        return new Response(streaming ? sse(data) : JSON.stringify(data))
      }
      const data = { model: "custom-model", choices: [{ message: { content: "fixture answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      return new Response(streaming ? sse({ ...data, choices: [{ index: 0, delta: { content: "fixture answer" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n" : JSON.stringify(data))
    })
    const target = { provider: provider.id, model: "custom-model" }
    const request = { ...target, messages: [{ role: "user" as const, content: "hello" }] }
    const alice = buildOwnerProviderFacade(identities.alice.id, target), bob = buildOwnerProviderFacade(identities.bob.id, target)
    const onChunk = vi.fn(), onError = vi.fn(), onDone = vi.fn()
    const results = await Promise.all([
      alice.complete(request), bob.complete(request),
      alice.stream(request, { onChunk, onError, onDone }), bob.stream(request, { onChunk, onError, onDone }),
    ])
    expect(results.every((result) => result.provider === provider.id && result.message.content === "fixture answer")).toBe(true)
    expect(onDone).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
    const getHeaders = () => network.mock.calls.map(([, init]) => new Headers(init?.headers).get(provider.header))
    const expectedHeader = (key: string) => provider.header === "authorization" ? `Bearer ${key}` : key
    expect(getHeaders().sort()).toEqual([expectedHeader(aliceKey), expectedHeader(aliceKey), expectedHeader(bobKey), expectedHeader(bobKey)].sort())
    rpcData(await save(aliceToken, `${aliceKey}-rotated`, provider.id), successSchema)
    await alice.stream(request, {})
    await bob.complete(request)
    expect(getHeaders().slice(4)).toEqual([expectedHeader(`${aliceKey}-rotated`), expectedHeader(bobKey)])
    rpcData(await remove(aliceToken, provider.id), successSchema)
    await expect(alice.stream(request, { onError })).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(network).toHaveBeenCalledTimes(6)
    await bob.stream(request, {})
    expect(getHeaders().at(-1)).toBe(expectedHeader(bobKey))
    for (const [url] of network.mock.calls) {
      const expectedUrl = String(url).includes("streamGenerateContent") ? provider.url.replace(":generateContent", ":streamGenerateContent?alt=sse") : provider.url
      expect(String(url)).toBe(expectedUrl)
      expect(String(url)).not.toContain(aliceKey)
      expect(String(url)).not.toContain(bobKey)
    }
    expect(JSON.stringify([onChunk.mock.calls, onError.mock.calls, onDone.mock.calls])).not.toContain(aliceKey)
    expect(JSON.stringify([onChunk.mock.calls, onError.mock.calls, onDone.mock.calls])).not.toContain(bobKey)
    expect((await status(aliceToken, provider.id)).provider.hasKey).toBe(false)
    expect((await status(bobToken, provider.id)).provider.hasKey).toBe(true)
  })
})
