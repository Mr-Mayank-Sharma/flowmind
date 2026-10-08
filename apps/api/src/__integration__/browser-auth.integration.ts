import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, rpc, rpcData } from "./fixtures"

const origin = process.env.APP_URL!
const browserHeaders = { origin, "x-flowmind-client": "browser" }
const browserResult = z.object({ token: z.string(), user: z.object({ id: z.string() }) }).strict()
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => { identities = await createIdentityFixture() })
afterEach(async () => { await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

function login(headers = browserHeaders) {
  return rpc(server, "auth.login", { method: "POST", headers, input: { email: identities.alice.email, password: identities.password } })
}

function refresh(cookie: string, headers: Record<string, string> = browserHeaders) {
  return rpc(server, "auth.refresh", { method: "POST", headers: { ...headers, cookie } })
}

function refreshCookie(response: Awaited<ReturnType<typeof login>>) {
  const headers = response.headers["set-cookie"]
  const cookie = (Array.isArray(headers) ? headers : [headers]).find((value) => value?.startsWith("flowmind_refresh_v2="))
  expect(cookie).toBeDefined()
  return cookie!
}

describe("browser authentication transport", () => {
  it("keeps refresh credentials out of JSON and in a scoped HttpOnly cookie", async () => {
    const response = await login()
    const result = rpcData(response, browserResult)
    expect(result.user.id).toBe(identities.alice.id)
    expect(response.headers["cache-control"]).toBe("no-store")
    const cookie = refreshCookie(response)
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("SameSite=Lax")
    expect(cookie).toContain("Path=/trpc;")
    expect(cookie).not.toContain("Domain=")
    expect(response.body).not.toContain(cookie.split(";")[0]!.split("=")[1]!)
  })

  it("rotates the cookie, denies replay and clears an invalid browser session", async () => {
    const original = refreshCookie(await login()).split(";")[0]!
    const rotated = await refresh(original)
    rpcData(rotated, browserResult)
    expect(refreshCookie(rotated).split(";")[0]).not.toBe(original)
    const replay = await refresh(original)
    expect(replay.statusCode).toBe(401)
    expect(refreshCookie(replay)).toContain("Max-Age=0")
  })

  it.each([`${origin}.evil.invalid`, "https://evil.invalid", "null", `${origin}/path`])("rejects disallowed origin %s before issuing credentials", async (untrustedOrigin) => {
    const response = await login({ ...browserHeaders, origin: untrustedOrigin })
    expect(response.statusCode).toBe(403)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(0)
  })

  it("requires both an exact origin and the browser CSRF header for cookie use", async () => {
    const cookie = refreshCookie(await login()).split(";")[0]!
    const invalidHeaders: Record<string, string>[] = [{}, { origin }, { "x-flowmind-client": "browser" }]
    for (const headers of invalidHeaders) {
      expect((await refresh(cookie, headers)).statusCode).toBe(403)
    }
    expect((await refresh(cookie)).statusCode).toBe(200)
  })

  it("does not expose native refresh JSON to a browser that omits the client header", async () => {
    const response = await rpc(server, "auth.login", { method: "POST", headers: { origin }, input: { email: identities.alice.email, password: identities.password } })
    expect(response.statusCode).toBe(403)
  })

  it("rejects cookie-only logout CSRF without revoking the session", async () => {
    const response = await login()
    const { token } = rpcData(response, browserResult)
    const cookie = refreshCookie(response).split(";")[0]!
    const rejected = await rpc(server, "auth.logout", { method: "POST", headers: { cookie } })
    expect(rejected.statusCode).toBe(403)
    expect((await rpc(server, "auth.me", { token })).statusCode).toBe(200)
  })

  it("revokes the cookie session on logout even without a usable access token", async () => {
    const response = await login()
    const { token } = rpcData(response, browserResult)
    const cookie = refreshCookie(response).split(";")[0]!
    const logout = await rpc(server, "auth.logout", { method: "POST", headers: { ...browserHeaders, cookie } })
    expect(logout.statusCode).toBe(200)
    expect(refreshCookie(logout)).toContain("Max-Age=0")
    expect((await rpc(server, "auth.me", { token })).statusCode).toBe(401)
    expect((await refresh(cookie)).statusCode).toBe(401)
  })

  it("preserves native bearer clients without issuing cookies", async () => {
    const response = await rpc(server, "auth.login", { method: "POST", input: { email: identities.alice.email, password: identities.password } })
    const tokens = rpcData(response, z.object({ token: z.string(), refreshToken: z.string() }))
    expect(response.headers["set-cookie"]).toBeUndefined()
    const rotated = await rpc(server, "auth.refresh", { method: "POST", input: { refreshToken: tokens.refreshToken } })
    rpcData(rotated, z.object({ token: z.string(), refreshToken: z.string() }))
  })

  it("rejects ambiguous cookies without consuming a valid refresh credential", async () => {
    const cookie = refreshCookie(await login()).split(";")[0]!
    const response = await refresh(`${cookie}; ${cookie}`)
    expect(response.statusCode).toBe(400)
    expect((await refresh(cookie)).statusCode).toBe(200)
  })

  it("allows only exact CORS origins with credentials", async () => {
    const request = (requestOrigin: string) => server.inject({ method: "OPTIONS", url: "/trpc/auth.refresh", headers: {
      origin: requestOrigin, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-flowmind-client",
    } })
    const allowed = await request(origin)
    expect(allowed.statusCode).toBe(204)
    expect(allowed.headers["access-control-allow-origin"]).toBe(origin)
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true")
    const rejected = await request(`${origin}.evil.invalid`)
    expect(rejected.statusCode).toBe(403)
    expect(rejected.headers["access-control-allow-origin"]).toBeUndefined()
  })
})
