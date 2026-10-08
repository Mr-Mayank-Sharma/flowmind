import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { AuthService, createAuthSession } from "@flowmind/auth"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"
import { totp } from "./totp"

const tokensSchema = z.object({ token: z.string(), refreshToken: z.string() })
const challengeSchema = z.object({ mfaRequired: z.literal(true), challengeToken: z.string(), expiresAt: z.string() }).strict()
const setupSchema = z.object({ secret: z.string(), otpauthUrl: z.string(), expiresAt: z.string() })
const enabledSchema = tokensSchema.extend({ recoveryCodes: z.array(z.string()).length(10) })
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => { identities = await createIdentityFixture() })
afterEach(async () => { await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

const user = () => prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })
const signIn = () => rpc(server, "auth.login", { method: "POST", input: { email: identities.alice.email, password: identities.password } })
const me = (token: string) => rpc(server, "auth.me", { token })
const complete = (challengeToken: string, code: string) => rpc(server, "auth.completeMfa", { method: "POST", input: { challengeToken, code } })
const security = (procedure: string, token: string, input: Record<string, string>) => rpc(server, procedure, { method: "POST", token, input })

async function enroll() {
  const original = await login(server, identities.alice.email, identities.password)
  const setup = rpcData(await security("auth.setupMfa", original.token, { currentPassword: identities.password }), setupSchema)
  const confirmed = rpcData(await security("auth.confirmMfa", original.token, { currentPassword: identities.password, token: totp(setup.secret, Date.now() - 30_000) }), enabledSchema)
  return { original, setup, confirmed }
}

describe("durable multi-factor authentication", () => {
  it("uses an independent RFC 6238 test vector", () => {
    expect(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000)).toBe("287082")
  })

  it("requires password reauthentication and stores only encrypted pending secrets", async () => {
    const original = await login(server, identities.alice.email, identities.password)
    expect((await security("auth.setupMfa", original.token, {})).statusCode).toBe(400)
    expect((await security("auth.setupMfa", original.token, { currentPassword: "wrong-password" })).statusCode).toBe(403)
    expect((await user()).mfaPendingSecret).toBeNull()
    const setup = rpcData(await security("auth.setupMfa", original.token, { currentPassword: identities.password }), setupSchema)
    const stored = await user()
    expect(stored.mfaEnabled).toBe(false)
    expect(stored.mfaSecret).toBeNull()
    expect(stored.mfaPendingSecret).toMatch(/^mfa:v1:/)
    expect(stored.mfaPendingSecret).not.toContain(setup.secret)
    expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\//)
    expect((await security("auth.confirmMfa", original.token, { currentPassword: identities.password, token: "invalid" })).statusCode).toBe(400)
    expect((await user()).mfaFailedAttempts).toBe(1)
    await prisma.user.update({ where: { id: identities.alice.id }, data: { mfaPendingExpiresAt: new Date(0) } })
    expect((await security("auth.confirmMfa", original.token, { currentPassword: identities.password, token: totp(setup.secret) })).statusCode).toBe(400)
    expect((await user()).mfaEnabled).toBe(false)
  })

  it("activates MFA, revokes all old sessions, and replaces only the reauthenticated session", async () => {
    const independent = await login(server, identities.alice.email, identities.password)
    const { original, setup, confirmed } = await enroll()
    const stored = await user()
    expect(stored.mfaEnabled).toBe(true)
    expect(stored.mfaPendingSecret).toBeNull()
    expect(stored.mfaSecret).toMatch(/^mfa:v1:/)
    expect(stored.mfaSecret).not.toContain(setup.secret)
    for (const tokens of [original, independent]) {
      expect((await me(tokens.token)).statusCode).toBe(401)
      expect((await rpc(server, "auth.refresh", { method: "POST", input: { refreshToken: tokens.refreshToken } })).statusCode).toBe(401)
    }
    expect((await me(confirmed.token)).statusCode).toBe(200)
    expect(await prisma.authSession.count({ where: { userId: stored.id, revokedAt: null } })).toBe(1)
    const hashes = await prisma.mfaRecoveryCode.findMany({ where: { userId: stored.id } })
    expect(hashes).toHaveLength(10)
    expect(hashes.map((entry) => entry.codeHash).sort()).toEqual(confirmed.recoveryCodes.map((value) => createHash("sha256").update(`${stored.id}:${value}`).digest("hex")).sort())
    expect(JSON.stringify(hashes)).not.toContain(confirmed.recoveryCodes[0])
    expect((await security("auth.setupMfa", confirmed.token, { currentPassword: identities.password })).statusCode).toBe(409)
    await expect(createAuthSession(stored.id, stored.authVersion)).rejects.toThrow(/challenge/)
    expect(await AuthService.login({ email: stored.email, password: identities.password })).toHaveProperty("mfaRequired", true)
  })

  it("never gives a partially authenticated browser credentials or a session", async () => {
    await enroll()
    const before = await prisma.authSession.count({ where: { userId: identities.alice.id } })
    const response = await rpc(server, "auth.login", { method: "POST", headers: { origin: process.env.APP_URL!, "x-flowmind-client": "browser" }, input: { email: identities.alice.email, password: identities.password } })
    const challenge = rpcData(response, challengeSchema)
    expect(response.headers["set-cookie"]).toBeUndefined()
    expect((await me(challenge.challengeToken)).statusCode).toBe(401)
    expect((await rpc(server, "auth.refresh", { method: "POST", input: { refreshToken: challenge.challengeToken } })).statusCode).toBe(401)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(before)
    const stored = await prisma.mfaChallenge.findUniqueOrThrow({ where: { id: challenge.challengeToken.split(".")[0] } })
    expect(stored.tokenHash).toBe(createHash("sha256").update(challenge.challengeToken).digest("hex"))
    expect(JSON.stringify(stored)).not.toContain(challenge.challengeToken)
  })

  it("consumes a TOTP and challenge atomically under concurrency and rejects cross-challenge replay", async () => {
    const { setup } = await enroll()
    const first = rpcData(await signIn(), challengeSchema)
    const second = rpcData(await signIn(), challengeSchema)
    const code = totp(setup.secret)
    const replies = await Promise.all([complete(first.challengeToken, code), complete(first.challengeToken, code)])
    expect(replies.map((entry) => entry.statusCode).sort()).toEqual([200, 400])
    const issued = rpcData(replies.find((entry) => entry.statusCode === 200)!, tokensSchema)
    expect((await me(issued.token)).statusCode).toBe(200)
    expect((await complete(second.challengeToken, code)).statusCode).toBe(400)
  })

  it("consumes recovery codes once across different challenges", async () => {
    const { confirmed } = await enroll()
    const first = rpcData(await signIn(), challengeSchema)
    const second = rpcData(await signIn(), challengeSchema)
    const replies = await Promise.all([complete(first.challengeToken, confirmed.recoveryCodes[0]!), complete(second.challengeToken, confirmed.recoveryCodes[0]!)])
    expect(replies.map((entry) => entry.statusCode).sort()).toEqual([200, 400])
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: identities.alice.id, usedAt: { not: null } } })).toBe(1)
  })

  it("upgrades legacy plaintext secrets only after a valid one-use factor", async () => {
    const { setup } = await enroll()
    await prisma.user.update({ where: { id: identities.alice.id }, data: { mfaSecret: setup.secret } })
    const challenge = rpcData(await signIn(), challengeSchema)
    expect((await complete(challenge.challengeToken, "invalid")).statusCode).toBe(400)
    expect((await user()).mfaSecret).toBe(setup.secret)
    expect((await complete(challenge.challengeToken, totp(setup.secret))).statusCode).toBe(200)
    expect((await user()).mfaSecret).toMatch(/^mfa:v1:/)
  })

  it("rejects expired and invalidated challenges without consuming recovery codes", async () => {
    const { confirmed } = await enroll()
    const first = rpcData(await signIn(), challengeSchema)
    await prisma.mfaChallenge.update({ where: { id: first.challengeToken.split(".")[0] }, data: { expiresAt: new Date(0) } })
    expect((await complete(first.challengeToken, confirmed.recoveryCodes[0]!)).statusCode).toBe(400)
    const second = rpcData(await signIn(), challengeSchema)
    await prisma.user.update({ where: { id: identities.alice.id }, data: { authVersion: { increment: 1 } } })
    expect((await complete(second.challengeToken, confirmed.recoveryCodes[0]!)).statusCode).toBe(400)
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: identities.alice.id, usedAt: { not: null } } })).toBe(0)
  })

  it("locks factor guessing across multiple challenges and allows recovery after the lock expires", async () => {
    const { confirmed } = await enroll()
    const first = rpcData(await signIn(), challengeSchema)
    const second = rpcData(await signIn(), challengeSchema)
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await complete(attempt % 2 ? first.challengeToken : second.challengeToken, "invalid")).statusCode).toBe(400)
    }
    const locked = await user()
    expect(locked.mfaFailedAttempts).toBe(5)
    expect(locked.mfaLockedUntil!.getTime()).toBeGreaterThan(Date.now())
    expect((await complete(first.challengeToken, confirmed.recoveryCodes[0]!)).statusCode).toBe(400)
    await prisma.user.update({ where: { id: locked.id }, data: { mfaLockedUntil: new Date(0) } })
    expect((await complete(first.challengeToken, confirmed.recoveryCodes[0]!)).statusCode).toBe(200)
    expect((await user()).mfaFailedAttempts).toBe(0)
  })

  it("requires a password and unused factor to disable, invalidates sessions and deletes recovery hashes", async () => {
    const { confirmed } = await enroll()
    const challenge = rpcData(await signIn(), challengeSchema)
    expect((await security("auth.disableMfa", confirmed.token, { currentPassword: "wrong", token: confirmed.recoveryCodes[0]! })).statusCode).toBe(403)
    expect((await security("auth.disableMfa", confirmed.token, { currentPassword: identities.password, token: "invalid" })).statusCode).toBe(400)
    expect((await user()).mfaEnabled).toBe(true)
    const result = rpcData(await security("auth.disableMfa", confirmed.token, { currentPassword: identities.password, token: confirmed.recoveryCodes[0]! }), tokensSchema)
    expect((await me(confirmed.token)).statusCode).toBe(401)
    expect((await me(result.token)).statusCode).toBe(200)
    expect((await user()).mfaSecret).toBeNull()
    expect((await user()).mfaEnabled).toBe(false)
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect((await complete(challenge.challengeToken, confirmed.recoveryCodes[1]!)).statusCode).toBe(400)
    expect(rpcData(await signIn(), tokensSchema).token).toBeTruthy()
  })
})
