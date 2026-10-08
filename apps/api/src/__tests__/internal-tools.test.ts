import Fastify, { type FastifyInstance } from "fastify"
import { afterEach, describe, expect, it, vi } from "vitest"
import { registerInternalTools } from "../plugins/internal-tools"
import type { ToolExecutionRequest, ToolExecutionResult } from "../services/tool-execution"

vi.mock("@flowmind/db", () => ({ prisma: { user: {} } }))
vi.mock("../lib/config", () => ({ config: { internalApiKey: "service-fixture" } }))

const serviceHeaders = { "x-internal-token": "service-fixture", "content-type": "application/json" }
const result: ToolExecutionResult = {
  result: { output: "fixture output", title: "Fixture", metadata: {} },
  session: {
    id: "tool-session-fixture",
    ownerId: "alice",
    status: "ACTIVE",
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
    closedAt: null,
  },
}
const servers: FastifyInstance[] = []

async function fixture(token: string | undefined = "service-fixture") {
  const ownerExists = vi.fn(async (ownerId: string) => ownerId === "alice")
  const execute = vi.fn(async (_request: ToolExecutionRequest) => result)
  const server = Fastify({ logger: false })
  servers.push(server)
  await registerInternalTools(server, { token: () => token, ownerExists, execute })
  await server.ready()
  return { server, ownerExists, execute }
}

afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())) })

describe("internal tool execution boundary", () => {
  it("authenticates before parsing or owner lookup", async () => {
    const { server, ownerExists, execute } = await fixture()
    for (const headers of [{}, { authorization: "Bearer browser-jwt" }, { "x-internal-token": "wrong" }, { ...serviceHeaders, origin: "https://browser.invalid" }]) {
      const response = await server.inject({
        method: "POST",
        url: "/api/internal/execute-tool",
        headers: { "content-type": "application/json", ...headers },
        payload: "{secret-malformed-json",
      })
      expect(response.statusCode).toBe(401)
      expect(response.body).not.toContain("secret-malformed-json")
    }
    expect(ownerExists).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it("requires a configured service token", async () => {
    const { server, execute } = await fixture("")
    const response = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool",
      headers: serviceHeaders,
      payload: { ownerId: "alice", toolId: "read", args: {} },
    })
    expect(response.statusCode).toBe(401)
    expect(execute).not.toHaveBeenCalled()
  })

  it("validates the trusted owner and dispatches owner-bound execution", async () => {
    const { server, ownerExists, execute } = await fixture()
    const response = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool",
      headers: serviceHeaders,
      payload: { ownerId: "alice", toolId: "read", args: { filePath: "portfolio/index.html" } },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ output: "fixture output", title: "Fixture", metadata: {} })
    expect(ownerExists).toHaveBeenCalledWith("alice")
    expect(execute).toHaveBeenCalledWith({
      ownerId: "alice",
      toolId: "read",
      args: { filePath: "portfolio/index.html" },
      agent: "agent-runtime",
      approved: false,
    })
  })

  it("rejects unknown owners, malformed requests, and query parameters", async () => {
    const { server, execute } = await fixture()
    const unknownOwner = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool",
      headers: serviceHeaders,
      payload: { ownerId: "bob", toolId: "read", args: {} },
    })
    const malformed = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool",
      headers: serviceHeaders,
      payload: { ownerId: "alice", toolId: "../read", args: {} },
    })
    const query = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool?ownerId=alice",
      headers: serviceHeaders,
      payload: { ownerId: "alice", toolId: "read", args: {} },
    })
    expect(unknownOwner.statusCode).toBe(404)
    expect(malformed.statusCode).toBe(400)
    expect(query.statusCode).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it("normalizes execution failures without leaking internals", async () => {
    const { server, execute } = await fixture()
    execute.mockRejectedValue(new Error("secret host path"))
    const response = await server.inject({
      method: "POST",
      url: "/api/internal/execute-tool",
      headers: serviceHeaders,
      payload: { ownerId: "alice", toolId: "read", args: {} },
    })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({ error: "Tool execution failed" })
    expect(response.body).not.toContain("secret host path")
  })
})
