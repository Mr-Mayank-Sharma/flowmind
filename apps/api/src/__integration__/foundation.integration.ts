import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { prisma } from "@flowmind/db"
import { z } from "zod"
import { closeRedis, isRedisUp } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"

describe("real database and tRPC foundation", () => {
  let server: Awaited<ReturnType<typeof createIntegrationServer>>
  let identity: Awaited<ReturnType<typeof createIdentityFixture>>
  let aliceToken: string
  let bobToken: string
  let adminToken: string

  beforeAll(async () => {
    expect(await isRedisUp()).toBe(true)
    server = await createIntegrationServer()
    identity = await createIdentityFixture()
    aliceToken = (await login(server, identity.alice.email, identity.password)).token
    bobToken = (await login(server, identity.bob.email, identity.password)).token
    adminToken = (await login(server, identity.admin.email, identity.password)).token
  })

  afterAll(async () => {
    try {
      await identity?.dispose()
    } finally {
      await server?.close()
      closeRedis()
      await prisma.$disconnect()
    }
  })

  it("uses distinct persistent organizations and real login identities", async () => {
    expect(identity.orgA.id).not.toBe(identity.orgB.id)
    const alice = rpcData(await rpc(server, "auth.me", { token: aliceToken }), z.object({ id: z.string(), role: z.string() }))
    const bob = rpcData(await rpc(server, "auth.me", { token: bobToken }), z.object({ id: z.string(), role: z.string() }))
    expect(alice).toEqual({ id: identity.alice.id, role: "USER" })
    expect(bob).toEqual({ id: identity.bob.id, role: "USER" })
    expect(await prisma.orgMember.count({ where: { userId: identity.bob.id, orgId: identity.orgA.id } })).toBe(0)
  })

  it("rejects unauthenticated queries and mutations", async () => {
    expect((await rpc(server, "auth.me")).statusCode).toBe(401)
    expect((await rpc(server, "agents.create", { method: "POST", input: { name: "Denied" } })).statusCode).toBe(401)
  })

  it("persists agent mutations and denies another tenant read and update", async () => {
    const created = rpcData(await rpc(server, "agents.create", {
      method: "POST", token: aliceToken, input: { name: "Persistent configuration" },
    }), z.object({ id: z.string(), status: z.literal("STOPPED") }))
    expect(await prisma.agent.findUnique({ where: { id: created.id } })).toMatchObject({ userId: identity.alice.id, name: "Persistent configuration" })
    expect((await rpc(server, "agents.getById", { token: bobToken, input: { id: created.id } })).statusCode).toBe(404)
    expect((await rpc(server, "agents.update", { method: "POST", token: bobToken, input: { id: created.id, name: "Unauthorized" } })).statusCode).toBe(404)
    expect(rpcData(await rpc(server, "agents.list", { token: bobToken }), z.array(z.object({ id: z.string() })))).toEqual([])
    expect((await rpc(server, "agents.update", { method: "POST", token: aliceToken, input: { id: created.id, name: "Updated" } })).statusCode).toBe(200)
    expect(await prisma.agent.findUnique({ where: { id: created.id } })).toMatchObject({ name: "Updated" })
    expect((await rpc(server, "agents.delete", { method: "POST", token: aliceToken, input: { id: created.id } })).statusCode).toBe(200)
    expect(await prisma.agent.findUnique({ where: { id: created.id } })).toBeNull()
  })

  it("persists workflow graphs without granting cross-tenant access", async () => {
    const graph = { nodes: [], edges: [] }
    const created = rpcData(await rpc(server, "pipeline.create", {
      method: "POST", token: aliceToken, input: { name: "Persisted workflow", graph },
    }), z.object({ id: z.string() }))
    expect(await prisma.pipeline.findUnique({ where: { id: created.id } })).toMatchObject({ userId: identity.alice.id, graph })
    expect((await rpc(server, "pipeline.getById", { token: bobToken, input: { id: created.id } })).statusCode).toBe(404)
    expect((await rpc(server, "pipeline.update", { method: "POST", token: bobToken, input: { id: created.id, name: "Unauthorized" } })).statusCode).toBe(404)
    expect(await prisma.pipeline.findUnique({ where: { id: created.id } })).toMatchObject({ name: "Persisted workflow" })
  })

  it("checks administrator roles against real user records", async () => {
    const input = { id: `missing-${identity.fixtureId}` }
    expect((await rpc(server, "runtime.unregister", { method: "POST", token: aliceToken, input })).statusCode).toBe(403)
    expect((await rpc(server, "runtime.unregister", { method: "POST", token: adminToken, input })).statusCode).toBe(200)
  })
})
