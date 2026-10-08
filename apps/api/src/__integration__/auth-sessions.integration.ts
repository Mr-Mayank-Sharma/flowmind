import { createHash, randomBytes } from "node:crypto"
import jwt from "jsonwebtoken"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { prisma } from "@flowmind/db"
import { AuthService, createAuthSession, verifyAccessToken } from "@flowmind/auth"
import { z } from "zod"
import { closeRedis } from "../lib/redis"
import { JWT_SECRET } from "../lib/jwt-secret"
import { signHostClientToken } from "../services/host-auth"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"

const tokensSchema = z.object({ token: z.string(), refreshToken: z.string() })
const claimsSchema = z.object({ sub: z.string(), sid: z.string(), type: z.literal("access"), iss: z.literal("flowmind"), aud: z.literal("flowmind-api") })
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => { identities = await createIdentityFixture() })
afterEach(async () => { await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

function signIn() { return login(server, identities.alice.email, identities.password) }
function refresh(refreshToken: string) { return rpc(server, "auth.refresh", { method: "POST", input: { refreshToken } }) }
function me(token: string) { return rpc(server, "auth.me", { token }) }

describe("durable authentication sessions", () => {
  it("uses the same contract in the package and API, including revocation", async () => {
    const result = await AuthService.login({ email: identities.alice.email, password: identities.password })
    if ("mfaRequired" in result) throw new Error("Fixture does not have MFA enabled")
    expect((await me(result.tokens.accessToken)).statusCode).toBe(200)
    const apiTokens = await signIn()
    const principal = await AuthService.verifyToken(apiTokens.token)
    expect(principal.user.id).toBe(identities.alice.id)
    expect(principal.user).not.toHaveProperty("passwordHash")
    const rotated = await AuthService.refreshAccessToken(apiTokens.refreshToken)
    expect((await me(rotated.accessToken)).statusCode).toBe(200)
    await AuthService.revokeToken(rotated.accessToken)
    expect((await me(rotated.accessToken)).statusCode).toBe(401)
  })

  it("rejects a session for a different subject and a host-client credential", async () => {
    const { sid } = claimsSchema.parse(jwt.decode((await signIn()).token))
    const forgedSubject = jwt.sign({ sub: identities.bob.id, sid, type: "access" }, JWT_SECRET, { issuer: "flowmind", audience: "flowmind-api", expiresIn: "15m" })
    expect((await me(forgedSubject)).statusCode).toBe(401)
    const hostToken = signHostClientToken({ type: "host-client", clientId: "fixture-client", groupId: "fixture-group", email: identities.alice.email })
    expect((await me(hostToken)).statusCode).toBe(401)
    expect((await refresh(hostToken)).statusCode).toBe(401)
  })

  it("rejects credentials verified before a concurrent account security change", async () => {
    const tokens = await signIn()
    await prisma.user.update({ where: { id: identities.alice.id }, data: { authVersion: { increment: 1 } } })
    await expect(createAuthSession(identities.alice.id, identities.alice.authVersion)).rejects.toThrow(/credential/)
    await expect(verifyAccessToken(tokens.token)).rejects.toThrow(/credential/)
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401)
  })

  it("issues a purpose-bound access token and stores only refresh hashes", async () => {
    const tokens = await signIn()
    const claims = claimsSchema.parse(jwt.decode(tokens.token))
    expect(claims.sub).toBe(identities.alice.id)
    const session = await prisma.authSession.findUniqueOrThrow({ where: { id: claims.sid }, include: { refreshTokens: true } })
    expect(session.userId).toBe(identities.alice.id)
    expect(session.refreshTokens).toHaveLength(1)
    expect(session.refreshTokens[0]?.tokenHash).toBe(createHash("sha256").update(tokens.refreshToken).digest("hex"))
    expect(JSON.stringify(session)).not.toContain(tokens.refreshToken)
    expect((await me(tokens.token)).statusCode).toBe(200)
  })

  it("rejects refresh credentials as access, access as refresh, and legacy tokens", async () => {
    const tokens = await signIn()
    expect((await me(tokens.refreshToken)).statusCode).toBe(401)
    expect((await refresh(tokens.token)).statusCode).toBe(401)
    const legacy = jwt.sign({ userId: identities.alice.id }, JWT_SECRET, { expiresIn: "15m" })
    expect((await me(legacy)).statusCode).toBe(401)
    expect((await refresh(legacy)).statusCode).toBe(401)
  })

  it("rejects wrong issuer, audience, purpose, missing expiry and algorithms", async () => {
    const tokens = await signIn()
    const { sub, sid } = claimsSchema.parse(jwt.decode(tokens.token))
    for (const override of [{ iss: "other" }, { aud: "other" }, { type: "refresh" }]) {
      const token = jwt.sign({ sub, sid, type: "access", iss: "flowmind", aud: "flowmind-api", ...override }, JWT_SECRET, { expiresIn: "15m" })
      expect((await me(token)).statusCode).toBe(401)
    }
    const base = { sub, sid, type: "access", iss: "flowmind", aud: "flowmind-api" }
    expect((await me(jwt.sign(base, JWT_SECRET, { algorithm: "HS512", expiresIn: "15m" }))).statusCode).toBe(401)
    expect((await me(jwt.sign(base, JWT_SECRET))).statusCode).toBe(401)
    expect((await me(jwt.sign(base, JWT_SECRET, { expiresIn: -1 }))).statusCode).toBe(401)
  })

  it("rotates once and revokes the entire family on verified replay, not other logins", async () => {
    const original = await signIn()
    const independent = await signIn()
    const rotated = rpcData(await refresh(original.refreshToken), tokensSchema)
    expect(rotated.refreshToken).not.toBe(original.refreshToken)
    expect((await me(rotated.token)).statusCode).toBe(200)
    expect((await refresh(original.refreshToken)).statusCode).toBe(401)
    expect((await me(original.token)).statusCode).toBe(401)
    expect((await me(rotated.token)).statusCode).toBe(401)
    expect((await refresh(rotated.refreshToken)).statusCode).toBe(401)
    expect((await me(independent.token)).statusCode).toBe(200)
  })

  it("serializes concurrent rotation and commits replay revocation", async () => {
    const tokens = await signIn()
    const responses = await Promise.all([refresh(tokens.refreshToken), refresh(tokens.refreshToken)])
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 401])
    const winner = responses.find((r) => r.statusCode === 200)!
    expect((await me(rpcData(winner, tokensSchema).token)).statusCode).toBe(401)
  })

  it("does not revoke a session when an attacker guesses a refresh identifier", async () => {
    const tokens = await signIn()
    const [id] = tokens.refreshToken.split(".")
    expect((await refresh(`${id}.${randomBytes(32).toString("base64url")}`)).statusCode).toBe(401)
    expect((await me(tokens.token)).statusCode).toBe(200)
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(200)
  })

  it("logs out only the authenticated session even when resource quotas are exhausted", async () => {
    const tokens = await signIn()
    const independent = await signIn()
    await prisma.pipeline.createMany({ data: Array.from({ length: 100 }, (_, i) => ({ userId: identities.alice.id, name: `Quota ${i}`, graph: { nodes: [], edges: [] } })) })
    expect((await rpc(server, "auth.logout", { method: "POST", token: tokens.token })).statusCode).toBe(200)
    expect((await me(tokens.token)).statusCode).toBe(401)
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401)
    expect((await me(independent.token)).statusCode).toBe(200)
  })

  it("invalidates all existing sessions after a password change", async () => {
    const first = await signIn()
    const second = await signIn()
    const nextPassword = "Changed-integration-passphrase"
    const response = await rpc(server, "auth.changePassword", { method: "POST", token: first.token, input: { currentPassword: identities.password, newPassword: nextPassword } })
    expect(response.statusCode).toBe(200)
    for (const tokens of [first, second]) {
      expect((await me(tokens.token)).statusCode).toBe(401)
      expect((await refresh(tokens.refreshToken)).statusCode).toBe(401)
    }
    expect((await me((await login(server, identities.alice.email, nextPassword)).token)).statusCode).toBe(200)
  })

  it("consumes password resets once under concurrency and invalidates sessions", async () => {
    const tokens = await signIn()
    const resetToken = randomBytes(32).toString("hex")
    await prisma.user.update({ where: { id: identities.alice.id }, data: {
      passwordResetToken: createHash("sha256").update(resetToken).digest("hex"), passwordResetExpiresAt: new Date(Date.now() + 60_000),
    } })
    const reset = () => rpc(server, "auth.resetPassword", { method: "POST", input: { token: resetToken, newPassword: "Reset-integration-passphrase" } })
    expect((await Promise.all([reset(), reset()])).map((r) => r.statusCode).sort()).toEqual([200, 400])
    expect((await me(tokens.token)).statusCode).toBe(401)
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401)
  })

  it("honors persistent session expiry and account deletion", async () => {
    const tokens = await signIn()
    const { sid } = claimsSchema.parse(jwt.decode(tokens.token))
    await prisma.authSession.update({ where: { id: sid }, data: { expiresAt: new Date(0) } })
    expect((await me(tokens.token)).statusCode).toBe(401)
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401)
    const other = await signIn()
    await prisma.orgMember.deleteMany({ where: { userId: identities.alice.id } })
    await prisma.user.delete({ where: { id: identities.alice.id } })
    expect((await me(other.token)).statusCode).toBe(401)
    expect((await refresh(other.refreshToken)).statusCode).toBe(401)
  })
})
