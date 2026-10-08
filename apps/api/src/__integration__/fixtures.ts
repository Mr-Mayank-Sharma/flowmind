import { randomUUID } from "node:crypto"
import bcrypt from "bcryptjs"
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify"
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify"
import { prisma } from "@flowmind/db"
import { z } from "zod"
import { appRouter } from "../routers"
import { createContext } from "../middleware/context"
import { registerBrowserSecurity } from "../plugins/browser-security"
import { registerSamlRoutes } from "../plugins/saml"
import { registerInternalInference } from "../plugins/internal-inference"

export async function createIntegrationServer() {
  const server = Fastify({ logger: false })
  await registerBrowserSecurity(server)
  await server.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: { router: appRouter, createContext },
  })
  await registerSamlRoutes(server)
  await registerInternalInference(server)
  await server.ready()
  return server
}

export function rpc(server: FastifyInstance, procedure: string, options: {
  token?: string
  input?: unknown
  method?: "GET" | "POST"
  headers?: Record<string, string>
} = {}) {
  const method = options.method ?? "GET"
  const payload = JSON.stringify(options.input ?? {})
  return server.inject({
    method,
    url: `/trpc/${procedure}${method === "GET" ? `?input=${encodeURIComponent(payload)}` : ""}`,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
    ...(method === "POST" ? { payload } : {}),
  })
}

export function rpcData<T>(response: LightMyRequestResponse, schema: z.ZodType<T>): T {
  if (response.statusCode !== 200) throw new Error(`RPC failed (${response.statusCode}): ${response.body}`)
  return schema.parse(z.object({ result: z.object({ data: z.unknown() }) }).parse(response.json()).result.data)
}

export async function createIdentityFixture() {
  const fixtureId = randomUUID()
  const password = "Integration-only-passphrase-2026"
  const passwordHash = await bcrypt.hash(password, 4)
  const records = await prisma.$transaction(async (db) => {
    const orgA = await db.org.create({ data: { name: "Integration A", slug: `integration-a-${fixtureId}` } })
    const orgB = await db.org.create({ data: { name: "Integration B", slug: `integration-b-${fixtureId}` } })
    const alice = await db.user.create({ data: { email: `alice-${fixtureId}@example.invalid`, name: "Alice", passwordHash, orgId: orgA.id } })
    const bob = await db.user.create({ data: { email: `bob-${fixtureId}@example.invalid`, name: "Bob", passwordHash, orgId: orgB.id } })
    const admin = await db.user.create({ data: { email: `admin-${fixtureId}@example.invalid`, name: "Admin", passwordHash, orgId: orgA.id, role: "ADMIN" } })
    await db.orgMember.createMany({ data: [
      { orgId: orgA.id, userId: alice.id, role: "OWNER" },
      { orgId: orgB.id, userId: bob.id, role: "OWNER" },
      { orgId: orgA.id, userId: admin.id, role: "ADMIN" },
    ] })
    return { alice, bob, admin, orgA, orgB }
  })
  const userIds = [records.alice.id, records.bob.id, records.admin.id]
  return {
    ...records,
    fixtureId,
    password,
    async dispose() {
      await prisma.$transaction(async (db) => {
        await db.agent.deleteMany({ where: { userId: { in: userIds } } })
        await db.pipeline.deleteMany({ where: { userId: { in: userIds } } })
        await db.orgMember.deleteMany({ where: { userId: { in: userIds } } })
        await db.user.deleteMany({ where: { id: { in: userIds } } })
        await db.org.deleteMany({ where: { id: { in: [records.orgA.id, records.orgB.id] } } })
      })
    },
  }
}

export async function login(server: FastifyInstance, email: string, password: string) {
  const response = await rpc(server, "auth.login", { method: "POST", input: { email, password } })
  return rpcData(response, z.object({ token: z.string(), refreshToken: z.string() }))
}
