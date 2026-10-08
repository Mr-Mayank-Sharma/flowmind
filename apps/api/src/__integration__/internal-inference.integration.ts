import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { prisma } from "@flowmind/db"
import { closeRedis } from "../lib/redis"
import { config } from "../lib/config"
import { providerCredentials } from "../services/provider-credentials"
import { createIdentityFixture, createIntegrationServer, login } from "./fixtures"

let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
const headers = () => ({ "x-internal-token": config.internalApiKey! })
const input = (userId: string) => ({ userId, provider: "openai", model: "custom-model", messages: [{ role: "user", content: "Hello" }] })
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
const answer = { model: "custom-model", choices: [{ message: { content: "Fixture answer" }, finish_reason: "stop" }], usage }
const streamAnswer = `data: ${JSON.stringify({ model: "custom-model", choices: [{ index: 0, delta: { content: "Fixture answer" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => { identities = await createIdentityFixture() })
afterEach(async () => { vi.restoreAllMocks(); await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

const dispatch = (userId: string, mode = "complete") => server.inject({ method: "POST", url: `/api/internal/llm/${mode}`, headers: headers(), payload: input(userId) })

describe("authenticated owner-scoped internal inference", () => {
  it("rejects browser access tokens and unknown owners before any inference", async () => {
    const browserToken = (await login(server, identities.alice.email, identities.password)).token
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"))
    for (const mode of ["complete", "stream"]) {
      const unauthorized = await server.inject({ method: "POST", url: `/api/internal/llm/${mode}`, headers: { authorization: `Bearer ${browserToken}` }, payload: input(identities.alice.id) })
      expect(unauthorized.statusCode).toBe(401)
      expect(unauthorized.body).not.toContain(browserToken)
      const nonexistent = await dispatch(`deleted-${identities.fixtureId}`, mode)
      expect(nonexistent.statusCode).toBe(404)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it("isolates two real encrypted owners across interleaved complete/stream and refreshes rotated/deleted keys", async () => {
    const keyA = `bridge-A-${identities.fixtureId}`, keyB = `bridge-B-${identities.fixtureId}`, rotated = `bridge-rotated-${identities.fixtureId}`
    await providerCredentials.save(identities.alice.id, "openai", keyA)
    await providerCredentials.save(identities.bob.id, "openai", keyB)
    const observed: string[] = []
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions")
      observed.push(new Headers(init?.headers).get("authorization") ?? "")
      const request = JSON.parse(String(init?.body)) as { stream?: boolean }
      return new Response(request.stream ? streamAnswer : JSON.stringify(answer))
    })
    const replies = await Promise.all([dispatch(identities.alice.id), dispatch(identities.bob.id), dispatch(identities.alice.id, "stream"), dispatch(identities.bob.id, "stream")])
    expect(replies.every((reply) => reply.statusCode === 200)).toBe(true)
    expect(observed.filter((value) => value === `Bearer ${keyA}`)).toHaveLength(2)
    expect(observed.filter((value) => value === `Bearer ${keyB}`)).toHaveLength(2)
    for (const reply of replies.slice(2)) {
      expect(reply.body.match(/event: done/g)).toHaveLength(1)
      expect(reply.body).not.toContain("event: error")
    }
    await providerCredentials.save(identities.alice.id, "openai", rotated)
    expect((await dispatch(identities.alice.id, "stream")).statusCode).toBe(200)
    expect(observed.at(-1)).toBe(`Bearer ${rotated}`)
    await providerCredentials.remove(identities.alice.id, "openai")
    const missing = await dispatch(identities.alice.id)
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.code).toBe("MISSING_CREDENTIAL")
    const missingStream = await dispatch(identities.alice.id, "stream")
    expect(missingStream.body).toContain('"code":"MISSING_CREDENTIAL"')
    expect(missingStream.body).not.toContain("event: done")
    expect(fetch).toHaveBeenCalledTimes(5)
    expect((await dispatch(identities.bob.id)).statusCode).toBe(200)
    expect(observed.at(-1)).toBe(`Bearer ${keyB}`)
    for (const secret of [keyA, keyB, rotated, config.internalApiKey!]) expect(replies.map((reply) => reply.body).join("") + missing.body + missingStream.body).not.toContain(secret)
  })

  it("fails closed on corrupt encrypted personal keys without outbound traffic", async () => {
    await prisma.providerCredential.create({ data: { userId: identities.alice.id, provider: "openai", encryptedValue: "corrupt-ciphertext" } })
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"))
    const response = await dispatch(identities.alice.id)
    const events = await dispatch(identities.alice.id, "stream")
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe("UNREADABLE_CREDENTIAL")
    expect(events.body).toContain('"code":"UNREADABLE_CREDENTIAL"')
    expect(events.body).not.toContain("event: done")
    expect(response.body + events.body).not.toContain("corrupt-ciphertext")
    expect(fetch).not.toHaveBeenCalled()
  })

  it("drops provider credential-echo errors before returning HTTP or SSE failures", async () => {
    const key = `bridge-secret-${identities.fixtureId}`
    await providerCredentials.save(identities.alice.id, "openai", key)
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(`failure echoes ${key}`, { status: 401 }))
    const response = await dispatch(identities.alice.id)
    const events = await dispatch(identities.alice.id, "stream")
    expect(response.statusCode).toBe(502)
    expect(response.json().error).toMatchObject({ code: "UPSTREAM_ERROR", status: 401 })
    expect(events.body).toContain('"status":401')
    expect(events.body).not.toContain("event: done")
    expect(response.body + events.body).not.toContain(key)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
