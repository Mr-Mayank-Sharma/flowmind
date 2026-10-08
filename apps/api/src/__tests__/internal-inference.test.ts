import Fastify, { type FastifyInstance } from "fastify"
import { request as httpRequest } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import { InferenceProviderError, ProviderCredentialError, type CompletionRequest, type CompletionResult, type ProviderFacade } from "@flowmind/llm-router"
import { registerInternalInference } from "../plugins/internal-inference"

vi.mock("@flowmind/db", () => ({ prisma: { providerCredential: {}, user: {} } }))
vi.mock("../lib/config", () => ({ config: { internalApiKey: "service-fixture", allowOperatorInferenceFallback: false } }))

const result: CompletionResult = { message: { role: "assistant", content: "Fixture answer" }, model: "custom", provider: "openai", finish_reason: "stop", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }
const body = { userId: "alice", provider: "openai", model: "custom", messages: [{ role: "user", content: "Hi" }] }
const serviceHeaders = { "x-internal-token": "service-fixture", "content-type": "application/json" }
const servers: FastifyInstance[] = []

async function fixture(token: string | undefined = "service-fixture") {
  const complete = vi.fn(async (_req: CompletionRequest) => result)
  const stream: ProviderFacade["stream"] = vi.fn(async (_req, callbacks) => {
    callbacks.onChunk?.({ delta: { content: "Fixture answer" }, model: "custom", provider: "openai" })
    return result
  })
  const provider = vi.fn((_userId: string): ProviderFacade => ({ id: "owner-scoped", baseUrl: "", complete, stream }))
  const ownerExists = vi.fn(async (userId: string) => userId === "alice" || userId === "bob")
  const server = Fastify({ logger: false })
  servers.push(server)
  await registerInternalInference(server, { token: () => token, provider, ownerExists })
  await server.ready()
  return { server, complete, stream: vi.mocked(stream), provider, ownerExists }
}

afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())) })

describe("internal inference service boundary", () => {
  it.each(["complete", "stream"])("authenticates %s before parsing or dispatch", async (mode) => {
    const { server, provider, ownerExists } = await fixture()
    for (const headers of [{}, { authorization: "Bearer browser-jwt" }, { "x-internal-token": "wrong" }, { ...serviceHeaders, authorization: "Bearer service-fixture" }, { ...serviceHeaders, origin: "https://browser.invalid" }]) {
      const response = await server.inject({ method: "POST", url: `/api/internal/llm/${mode}`, headers: { "content-type": "application/json", ...headers }, payload: "{secret-malformed-json" })
      expect(response.statusCode).toBe(401)
      expect(response.body).not.toContain("secret-malformed-json")
    }
    expect(ownerExists).not.toHaveBeenCalled()
    expect(provider).not.toHaveBeenCalled()
  })

  it("fails closed when the service token is not configured", async () => {
    const { server, provider } = await fixture("")
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: body })
    expect(response.statusCode).toBe(401)
    expect(provider).not.toHaveBeenCalled()
  })

  it("rejects duplicate credential headers", async () => {
    const { server, provider } = await fixture()
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: { ...serviceHeaders, "x-internal-token": ["service-fixture", "service-fixture"] }, payload: body })
    expect(response.statusCode).toBe(401)
    expect(provider).not.toHaveBeenCalled()
  })

  it("checks that the trusted owner exists", async () => {
    const { server, provider, ownerExists } = await fixture()
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: { authorization: "Bearer service-fixture" }, payload: { ...body, userId: "deleted-owner" } })
    expect(response.statusCode).toBe(404)
    expect(ownerExists).toHaveBeenCalledWith("deleted-owner")
    expect(provider).not.toHaveBeenCalled()
  })

  it("returns only normalized content and propagates an internal abort signal", async () => {
    const { server, provider, complete } = await fixture()
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: body })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(result)
    expect(provider).toHaveBeenCalledWith("alice")
    expect(complete).toHaveBeenCalledWith({ provider: "openai", model: "custom", messages: body.messages, signal: expect.any(AbortSignal) })
    expect(response.body).not.toContain("service-fixture")
  })

  it.each([
    { apiKey: "input-secret" }, { baseUrl: "https://bad.invalid" }, { signal: {} }, { userId: "\u0085bad" },
    { model: " " }, { provider: "OPENAI" }, { temperature: 2.1 }, { maxTokens: 0 }, { topP: 2 },
    { messages: [] }, { messages: Array.from({ length: 101 }, () => ({ role: "user", content: "x" })) },
    { messages: [{ role: "unknown", content: "input-secret" }] }, { messages: [{ role: "user", content: "x".repeat(100001) }] },
    { messages: [{ role: "tool", content: "x" }] }, { messages: [{ role: "user", content: "x", tool_calls: [] }] },
    { messages: [{ role: "user", content: "x", tool_call_id: "wrong-role" }] },
    { messages: [{ role: "user", content: [{ type: "text", text: "x", apiKey: "input-secret" }] }] },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "file:///private" } }] }] },
    { tools: Array.from({ length: 33 }, () => ({ type: "function", function: { name: "x", description: "x", parameters: {} } })) },
    { tools: [{ type: "function", function: { name: "x", description: "x", parameters: { constructor: {} } } }] },
    { tools: [{ type: "function", function: { name: "x", description: "x", parameters: Array.from({ length: 4100 }, () => null) } }] },
  ])("rejects an invalid request without inference: %j", async (invalid) => {
    const { server, provider, ownerExists } = await fixture()
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: { ...body, ...invalid } })
    expect(response.statusCode).toBe(400)
    expect(response.body).not.toContain("input-secret")
    expect(provider).not.toHaveBeenCalled()
    expect(ownerExists).not.toHaveBeenCalled()
  })

  it("bounds body size, rejects query parameters, and sanitizes JSON parser errors", async () => {
    const { server, provider } = await fixture()
    for (const entry of [
      { url: "/api/internal/llm/complete", payload: "{input-secret" },
      { url: "/api/internal/llm/complete?apiKey=input-secret", payload: JSON.stringify(body) },
      { url: "/api/internal/llm/complete", payload: JSON.stringify({ ...body, extra: "input-secret".repeat(50000) }), status: 413 },
    ]) {
      const response = await server.inject({ method: "POST", ...entry, headers: serviceHeaders })
      expect(response.statusCode).toBe(entry.status ?? 400)
      expect(response.body).not.toContain("input-secret")
    }
    expect(provider).not.toHaveBeenCalled()
  })

  it("accepts bounded tool calls and JSON options without dropping them", async () => {
    const { server, complete } = await fixture()
    const options = { tools: [{ type: "function", function: { name: "calculate", description: "Math", parameters: { type: "object", properties: { value: { type: "number" } } } } }], tool_choice: "auto", response_format: { type: "json_object" }, topP: 0.7, stop: ["END"] }
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: { ...body, ...options, messages: [{ role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "calculate", arguments: "{\"value\":1}" } }] }, { role: "tool", content: "2", tool_call_id: "call-1" }] } })
    expect(response.statusCode).toBe(200)
    expect(complete.mock.calls[0]?.[0]).toMatchObject(options)
  })

  it("emits one normalized done event after successful streaming", async () => {
    const { server, stream } = await fixture()
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/stream", headers: serviceHeaders, payload: body })
    expect(response.statusCode).toBe(200)
    expect(response.headers["content-type"]).toContain("text/event-stream")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body.match(/event: chunk/g)).toHaveLength(1)
    expect(response.body.match(/event: done/g)).toHaveLength(1)
    expect(response.body).not.toContain("event: error")
    expect(stream).toHaveBeenCalledTimes(1)
    expect(stream.mock.calls[0]?.[0].signal?.aborted).toBe(true)
  })

  it.each([new ProviderCredentialError("UNREADABLE_CREDENTIAL"), new Error("upstream input-secret"), new InferenceProviderError("UPSTREAM_ERROR", 401)])("returns safe failure categories for complete and streaming", async (failure) => {
    const { server, complete, stream } = await fixture()
    complete.mockRejectedValue(failure)
    stream.mockRejectedValue(failure)
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: body })
    expect(response.statusCode).toBe(failure instanceof ProviderCredentialError ? 400 : 502)
    const events = await server.inject({ method: "POST", url: "/api/internal/llm/stream", headers: serviceHeaders, payload: body })
    expect(events.body.match(/event: error/g)).toHaveLength(1)
    expect(events.body).not.toContain("event: done")
    expect(response.body + events.body).not.toContain("input-secret")
    if (failure instanceof InferenceProviderError) expect(response.json().error.status).toBe(401)
  })

  it("rejects unexpected credential fields in provider results", async () => {
    const { server, complete } = await fixture()
    complete.mockResolvedValue({ ...result, apiKey: "input-secret" } as CompletionResult)
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/complete", headers: serviceHeaders, payload: body })
    expect(response.statusCode).toBe(502)
    expect(response.body).not.toContain("input-secret")
  })

  it("bounds streaming output and never emits done after overflow", async () => {
    const { server, stream } = await fixture()
    stream.mockImplementation(async (_request, callbacks) => {
      for (let index = 0; index < 32; index++) callbacks.onChunk?.({ delta: { content: "x".repeat(100000) }, model: "custom", provider: "openai" })
      return result
    })
    const response = await server.inject({ method: "POST", url: "/api/internal/llm/stream", headers: serviceHeaders, payload: body })
    expect(response.body).not.toContain("event: done")
    expect(response.body.match(/event: error/g)).toHaveLength(1)
    expect(Buffer.byteLength(response.body)).toBeLessThan(2 * 1024 * 1024)
    expect(stream.mock.calls[0]?.[0].signal?.aborted).toBe(true)
  })

  it.each(["complete", "stream"] as const)("aborts %s dispatch when the internal client disconnects", async (mode) => {
    const { server, complete, stream } = await fixture()
    let dispatched!: () => void
    const dispatchStarted = new Promise<void>((resolve) => { dispatched = resolve })
    let cancelled!: () => void
    const aborted = new Promise<void>((resolve) => { cancelled = resolve })
    const awaitCancellation = async (req: CompletionRequest) => {
      dispatched()
      await new Promise<void>((resolve) => req.signal!.addEventListener("abort", () => { cancelled(); resolve() }, { once: true }))
      throw new InferenceProviderError("UPSTREAM_ERROR")
    }
    complete.mockImplementation(awaitCancellation)
    stream.mockImplementation(async (req, callbacks) => {
      callbacks.onChunk?.({ delta: { content: "started" }, model: "custom", provider: "openai" })
      return awaitCancellation(req)
    })
    const address = await server.listen({ host: "127.0.0.1", port: 0 })
    const client = httpRequest(`${address}/api/internal/llm/${mode}`, { method: "POST", headers: serviceHeaders })
    client.on("error", () => {})
    client.on("response", (response) => { response.on("error", () => {}); response.resume() })
    client.end(JSON.stringify(body))
    await dispatchStarted
    client.destroy()
    await aborted
    expect(mode === "complete" ? complete.mock.calls[0]?.[0].signal?.aborted : stream.mock.calls[0]?.[0].signal?.aborted).toBe(true)
  })
})
