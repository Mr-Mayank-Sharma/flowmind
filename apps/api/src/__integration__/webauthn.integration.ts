import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { AuthService, removeWebAuthnCredential, verifyAccessToken } from "@flowmind/auth"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, rpc, rpcData } from "./fixtures"
import { createPasskeyAuthenticator } from "./webauthn-fixture"
import { totp } from "./totp"

let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
const loginChallenges = new Set<string>()
const browser = { origin: process.env.APP_URL!, "x-flowmind-client": "browser" }
const binding = () => createHash("sha256").update(randomBytes(32)).digest("hex")

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => { identities = await createIdentityFixture() })
afterEach(async () => {
  await prisma.webAuthnChallenge.deleteMany({ where: { challenge: { in: [...loginChallenges] } } })
  loginChallenges.clear()
  await identities.dispose()
})
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

async function signIn(user = identities.alice) {
  const result = await AuthService.login({ email: user.email, password: identities.password })
  if ("mfaRequired" in result) throw new Error("Fixture requires an authenticated password session")
  const principal = await verifyAccessToken(result.tokens.accessToken)
  return { ...result, sessionId: principal.sessionId }
}

async function enrollment(user = identities.alice, authenticator = createPasskeyAuthenticator()) {
  const original = await signIn(user)
  const hash = binding()
  const options = await AuthService.registerWebAuthn(user.id, original.sessionId, identities.password, hash)
  return { original, hash, options, authenticator, response: authenticator.registration(options.challenge) }
}

async function enrolled(values: { counter?: number; flags?: number } = {}) {
  const operation = await enrollment()
  const result = await AuthService.verifyWebAuthn(identities.alice.id, operation.original.sessionId,
    operation.authenticator.registration(operation.options.challenge, values), operation.hash)
  return { ...operation, result, sessionId: (await verifyAccessToken(result.tokens.accessToken)).sessionId }
}

async function authentication() {
  const hash = binding()
  const options = await AuthService.getWebAuthnAuthOptions(hash)
  loginChallenges.add(options.challenge)
  return { hash, options }
}

const registrationFailures = [
  { name: "different origin", values: { origin: "https://attacker.invalid" } },
  { name: "different RP hash", values: { rpId: "attacker.invalid" } },
  { name: "missing user verification", values: { flags: 0x41 } },
  { name: "missing user presence", values: { flags: 0x44 } },
  { name: "invalid self-attestation signature", values: { invalidSignature: true } },
  { name: "cross-origin frame", values: { crossOrigin: true } },
  { name: "top-origin frame", values: { topOrigin: "https://attacker.invalid" } },
  { name: "authentication ceremony type", values: { type: "webauthn.get" } },
] as const

describe("durable server-owned passkeys", () => {
  it("verifies ES256 self-attestation, persists only verified key metadata, and replaces every prior session", async () => {
    const independent = await signIn()
    const operation = await enrolled({ counter: 4 })
    const stored = await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })
    expect(stored.userId).toBe(identities.alice.id)
    expect(Buffer.from(stored.publicKey)).toEqual(operation.authenticator.publicKey)
    expect(stored.counter).toBe(4n)
    expect(stored.userHandle).toBe(Buffer.from(identities.alice.id).toString("base64url"))
    expect(stored.rpId).toBe("localhost")
    expect(stored.transports).toEqual(["internal"])
    expect(stored.credentialDeviceType).toBe("singleDevice")
    expect(stored.credentialBackedUp).toBe(false)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).webauthnCredentials).toBeNull()
    for (const session of [independent, operation.original]) {
      await expect(verifyAccessToken(session.tokens.accessToken)).rejects.toThrow()
      await expect(AuthService.refreshAccessToken(session.tokens.refreshToken)).rejects.toThrow()
    }
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id, revokedAt: null } })).toBe(1)
    expect((await verifyAccessToken(operation.result.tokens.accessToken)).user.id).toBe(identities.alice.id)
    const next = await AuthService.registerWebAuthn(identities.alice.id, operation.sessionId, identities.password, binding())
    expect(next.excludeCredentials?.map((entry) => entry.id)).toContain(operation.authenticator.id)
    expect(next.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" })
  })

  it.each(registrationFailures)("rejects registration with $name", async ({ values }) => {
    const operation = await enrollment()
    await expect(AuthService.verifyWebAuthn(identities.alice.id, operation.original.sessionId,
      operation.authenticator.registration(operation.options.challenge, values), operation.hash)).rejects.toThrow()
    expect(await prisma.webAuthnCredential.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect((await verifyAccessToken(operation.original.tokens.accessToken)).user.id).toBe(identities.alice.id)
  })

  it("requires independent password proof and binds enrollment to one user, session, browser, version and expiry", async () => {
    const operation = await enrollment()
    const otherSession = await signIn()
    const bob = await signIn(identities.bob)
    await expect(AuthService.registerWebAuthn(identities.alice.id, operation.original.sessionId, "wrong-password", binding())).rejects.toThrow()
    for (const [userId, sessionId, hash] of [
      [identities.bob.id, bob.sessionId, operation.hash],
      [identities.alice.id, otherSession.sessionId, operation.hash],
      [identities.alice.id, operation.original.sessionId, binding()],
    ]) await expect(AuthService.verifyWebAuthn(userId!, sessionId!, operation.response, hash!)).rejects.toThrow()
    expect((await prisma.webAuthnChallenge.findUniqueOrThrow({ where: { challenge: operation.options.challenge } })).usedAt).toBeNull()
    await prisma.webAuthnChallenge.update({ where: { challenge: operation.options.challenge }, data: { expiresAt: new Date(0) } })
    await expect(AuthService.verifyWebAuthn(identities.alice.id, operation.original.sessionId, operation.response, operation.hash)).rejects.toThrow()
    const versioned = await enrollment()
    await prisma.user.update({ where: { id: identities.alice.id }, data: { authVersion: { increment: 1 } } })
    await expect(AuthService.verifyWebAuthn(identities.alice.id, versioned.original.sessionId, versioned.response, versioned.hash)).rejects.toThrow()
    expect(await prisma.webAuthnCredential.count({ where: { userId: identities.alice.id } })).toBe(0)
  })

  it("consumes registration once under concurrency and never accepts its replay", async () => {
    const operation = await enrollment()
    const verify = () => AuthService.verifyWebAuthn(identities.alice.id, operation.original.sessionId, operation.response, operation.hash)
    const results = await Promise.allSettled([verify(), verify()])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(await prisma.webAuthnCredential.count({ where: { userId: identities.alice.id } })).toBe(1)
    await expect(verify()).rejects.toThrow()
  })

  it("refuses enrollment after logout and global credential transfer between accounts", async () => {
    const revoked = await enrollment()
    await prisma.authSession.update({ where: { id: revoked.original.sessionId }, data: { revokedAt: new Date() } })
    await expect(AuthService.verifyWebAuthn(identities.alice.id, revoked.original.sessionId, revoked.response, revoked.hash)).rejects.toThrow()
    const existing = await enrolled()
    const bob = await enrollment(identities.bob, existing.authenticator)
    await expect(AuthService.verifyWebAuthn(identities.bob.id, bob.original.sessionId, bob.response, bob.hash)).rejects.toThrow("already registered")
    expect((await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: existing.authenticator.id } })).userId).toBe(identities.alice.id)
    expect((await verifyAccessToken(bob.original.tokens.accessToken)).user.id).toBe(identities.bob.id)
  })

  it("uses the stored key and counter, and rejects authentication challenge replay under concurrency", async () => {
    const operation = await enrolled({ counter: 3 })
    const login = await authentication()
    expect(login.options.userVerification).toBe("required")
    expect(login.options.allowCredentials ?? []).toHaveLength(0)
    const response = operation.authenticator.authentication(login.options.challenge, identities.alice.id, { counter: 4 })
    const verify = () => AuthService.verifyWebAuthnLogin(response, login.hash)
    const results = await Promise.allSettled([verify(), verify()])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    const fulfilled = results.find((result) => result.status === "fulfilled")
    if (!fulfilled || fulfilled.status !== "fulfilled" || "mfaRequired" in fulfilled.value) throw new Error("Passkey did not authenticate")
    expect(fulfilled.value.user.id).toBe(identities.alice.id)
    const stored = await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })
    expect(stored.counter).toBe(4n)
    expect(stored.lastUsedAt).toBeInstanceOf(Date)
    await expect(verify()).rejects.toThrow()
  })

  it.each([
    { name: "different origin", values: { origin: "https://attacker.invalid" } },
    { name: "different RP hash", values: { rpId: "attacker.invalid" } },
    { name: "missing verification", values: { flags: 0x01 } },
    { name: "missing presence", values: { flags: 0x04 } },
    { name: "invalid signature", values: { invalidSignature: true } },
    { name: "cross-origin frame", values: { crossOrigin: true } },
    { name: "top-origin frame", values: { topOrigin: "https://attacker.invalid" } },
    { name: "registration ceremony", values: { type: "webauthn.create" } },
    { name: "changed backup eligibility", values: { flags: 0x0d } },
  ])("rejects assertion with $name without changing credential or sessions", async ({ values }) => {
    const operation = await enrolled()
    const login = await authentication()
    const before = await prisma.authSession.count({ where: { userId: identities.alice.id } })
    await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(login.options.challenge, identities.alice.id, values), login.hash)).rejects.toThrow()
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(before)
    expect((await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })).lastUsedAt).toBeNull()
  })

  it("rejects regressing and duplicated nonzero counters even with separate fresh challenges", async () => {
    const operation = await enrolled({ counter: 4 })
    for (const counter of [0, 3, 4]) {
      const login = await authentication()
      await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(login.options.challenge, identities.alice.id, { counter }), login.hash)).rejects.toThrow()
    }
    const attempts = await Promise.all([authentication(), authentication()])
    const results = await Promise.allSettled(attempts.map((login) => AuthService.verifyWebAuthnLogin(
      operation.authenticator.authentication(login.options.challenge, identities.alice.id, { counter: 5 }), login.hash)))
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect((await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })).counter).toBe(5n)
  })

  it("supports zero-counter synced credentials and verified backup-state changes without accepting challenge replay", async () => {
    const operation = await enrolled({ flags: 0x4d })
    for (const flags of [0x1d, 0x0d]) {
      const login = await authentication()
      const response = operation.authenticator.authentication(login.options.challenge, identities.alice.id, { flags })
      expect(await AuthService.verifyWebAuthnLogin(response, login.hash)).toHaveProperty("user.id", identities.alice.id)
      await expect(AuthService.verifyWebAuthnLogin(response, login.hash)).rejects.toThrow()
      expect((await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })).credentialBackedUp).toBe(flags === 0x1d)
    }
  })

  it("requires exact user handle, server challenge, browser binding, purpose and unexpired configuration", async () => {
    const operation = await enrolled()
    for (const userId of [identities.bob.id, ""]) {
      const login = await authentication()
      await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(login.options.challenge, userId), login.hash)).rejects.toThrow()
    }
    const login = await authentication()
    const response = operation.authenticator.authentication(login.options.challenge, identities.alice.id)
    await expect(AuthService.verifyWebAuthnLogin(response, binding())).rejects.toThrow()
    expect((await prisma.webAuthnChallenge.findUniqueOrThrow({ where: { challenge: login.options.challenge } })).usedAt).toBeNull()
    await prisma.webAuthnChallenge.update({ where: { challenge: login.options.challenge }, data: { expiresAt: new Date(0) } })
    await expect(AuthService.verifyWebAuthnLogin(response, login.hash)).rejects.toThrow()
    const unknown = operation.authenticator.authentication(randomBytes(32).toString("base64url"), identities.alice.id)
    await expect(AuthService.verifyWebAuthnLogin(unknown, login.hash)).rejects.toThrow()
    const registration = await enrollment()
    await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(registration.options.challenge, identities.alice.id), registration.hash)).rejects.toThrow()
    const changed = await authentication()
    await prisma.webAuthnChallenge.update({ where: { challenge: changed.options.challenge }, data: { origin: "https://attacker.invalid" } })
    await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(changed.options.challenge, identities.alice.id), changed.hash)).rejects.toThrow()
  })

  it("ignores legacy JSON credentials and never accepts a caller-supplied challenge, key, counter or transports", async () => {
    const authenticator = createPasskeyAuthenticator()
    await prisma.user.update({ where: { id: identities.alice.id }, data: { webauthnChallenge: "legacy",
      webauthnCredentials: [{ id: authenticator.id, publicKey: authenticator.publicKey.toString("base64"), counter: 0, transports: ["internal"] }] } })
    const login = await authentication()
    const response = authenticator.authentication(login.options.challenge, identities.alice.id)
    await expect(AuthService.verifyWebAuthnLogin(response, login.hash)).rejects.toThrow()
    for (const field of ["challenge", "publicKey", "counter", "transports"]) {
      const fresh = await authentication()
      await expect(AuthService.verifyWebAuthnLogin({ ...authenticator.authentication(fresh.options.challenge, identities.alice.id), [field]: "injected" }, fresh.hash)).rejects.toThrow()
    }
    expect(await prisma.webAuthnCredential.count({ where: { userId: identities.alice.id } })).toBe(0)
  })

  it("preserves local MFA after passkey login and requires unused factors for enrollment and removal", async () => {
    const operation = await enrolled()
    const setup = await AuthService.setupMfaTOTP(identities.alice.id, identities.password)
    const confirmed = await AuthService.confirmMfaTOTP(identities.alice.id, identities.password, totp(setup.secret, Date.now() - 30_000))
    const session = await verifyAccessToken(confirmed.tokens.accessToken)
    const login = await authentication()
    const before = await prisma.authSession.count({ where: { userId: identities.alice.id } })
    const result = await AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(login.options.challenge, identities.alice.id), login.hash)
    if (!("mfaRequired" in result)) throw new Error("Passkey bypassed local MFA")
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(before)
    await expect(verifyAccessToken(result.challengeToken)).rejects.toThrow()
    await expect(AuthService.registerWebAuthn(identities.alice.id, session.sessionId, identities.password, binding())).rejects.toThrow()
    await AuthService.registerWebAuthn(identities.alice.id, session.sessionId, identities.password, binding(), confirmed.recoveryCodes[0])
    await expect(AuthService.registerWebAuthn(identities.alice.id, session.sessionId, identities.password, binding(), confirmed.recoveryCodes[0])).rejects.toThrow()
    const stored = await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })
    await expect(removeWebAuthnCredential(identities.alice.id, session.sessionId, stored.id, identities.password)).rejects.toThrow()
    const replacement = await removeWebAuthnCredential(identities.alice.id, session.sessionId, stored.id, identities.password, confirmed.recoveryCodes[1])
    expect(await prisma.webAuthnCredential.count({ where: { userId: identities.alice.id } })).toBe(0)
    await expect(verifyAccessToken(confirmed.tokens.accessToken)).rejects.toThrow()
    expect((await verifyAccessToken(replacement.tokens.accessToken)).user.id).toBe(identities.alice.id)
  })

  it("limits removal to the owner, requires password proof, and removes the login principal durably", async () => {
    const operation = await enrolled()
    const stored = await prisma.webAuthnCredential.findUniqueOrThrow({ where: { credentialId: operation.authenticator.id } })
    const bob = await signIn(identities.bob)
    await expect(removeWebAuthnCredential(identities.bob.id, bob.sessionId, stored.id, identities.password)).rejects.toThrow()
    await expect(removeWebAuthnCredential(identities.alice.id, operation.sessionId, stored.id, "wrong-password")).rejects.toThrow()
    const login = await authentication()
    const replacement = await removeWebAuthnCredential(identities.alice.id, operation.sessionId, stored.id, identities.password)
    await expect(AuthService.verifyWebAuthnLogin(operation.authenticator.authentication(login.options.challenge, identities.alice.id), login.hash)).rejects.toThrow()
    await expect(verifyAccessToken(operation.result.tokens.accessToken)).rejects.toThrow()
    expect((await verifyAccessToken(replacement.tokens.accessToken)).user.id).toBe(identities.alice.id)
  })

  it("exposes browser-only cookie-bound ceremonies and private credential lists through the real API", async () => {
    const operation = await signIn()
    expect((await rpc(server, "auth.webauthnAuthOptions", { method: "POST" })).statusCode).toBe(403)
    expect((await rpc(server, "auth.webauthnAuthOptions", { method: "POST", headers: { ...browser, origin: "https://attacker.invalid" } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.registerWebauthn", { method: "POST", token: operation.tokens.accessToken, headers: browser, input: { currentPassword: "wrong-password" } })).statusCode).toBe(403)
    const optionsReply = await rpc(server, "auth.registerWebauthn", { method: "POST", token: operation.tokens.accessToken, headers: browser, input: { currentPassword: identities.password } })
    const options = rpcData(optionsReply, z.object({ challenge: z.string() }))
    const authenticator = createPasskeyAuthenticator()
    const credential = authenticator.registration(options.challenge)
    const cookieHeader = [optionsReply.headers["set-cookie"]].flat().find((value) => value?.startsWith("flowmind_passkey_"))
    if (!cookieHeader) throw new Error("Enrollment binding cookie missing")
    expect(cookieHeader).toContain("HttpOnly")
    expect(cookieHeader).toContain("SameSite=Lax")
    const cookie = cookieHeader.split(";")[0]!
    const verify = (headers: Record<string, string> = browser) => rpc(server, "auth.verifyWebauthn", { method: "POST", token: operation.tokens.accessToken, headers, input: { credential } })
    expect((await verify()).statusCode).toBe(403)
    const replacement = await verify({ ...browser, cookie })
    const accepted = rpcData(replacement, z.object({ token: z.string() }).passthrough())
    expect(accepted).not.toHaveProperty("refreshToken")
    expect(JSON.stringify(replacement.headers["set-cookie"])).toContain("flowmind_refresh_v2")
    const listed = await rpc(server, "auth.passkeys", { token: accepted.token })
    const list = rpcData(listed, z.object({ credentials: z.array(z.object({ id: z.string() })) }))
    expect(list.credentials).toHaveLength(1)
    for (const secret of ["publicKey", "userHandle", "credentialId", "counter"]) expect(listed.body).not.toContain(secret)
    const bob = await signIn(identities.bob)
    expect(rpcData(await rpc(server, "auth.passkeys", { token: bob.tokens.accessToken }), z.object({ credentials: z.array(z.unknown()) })).credentials).toHaveLength(0)
    const loginOptionsReply = await rpc(server, "auth.webauthnAuthOptions", { method: "POST", headers: browser })
    const loginOptions = rpcData(loginOptionsReply, z.object({ challenge: z.string() }))
    loginChallenges.add(loginOptions.challenge)
    const loginCookieHeader = [loginOptionsReply.headers["set-cookie"]].flat().find((value) => value?.startsWith("flowmind_passkey_"))
    if (!loginCookieHeader) throw new Error("Login binding cookie missing")
    const loginInput = { credential: authenticator.authentication(loginOptions.challenge, identities.alice.id) }
    expect((await rpc(server, "auth.verifyWebauthnLogin", { method: "POST", headers: browser, input: loginInput })).statusCode).toBe(403)
    const reply = await rpc(server, "auth.verifyWebauthnLogin", { method: "POST", headers: { ...browser, cookie: loginCookieHeader.split(";")[0]! }, input: loginInput })
    expect(rpcData(reply, z.object({ user: z.object({ id: z.string() }) })).user.id).toBe(identities.alice.id)
    expect(reply.body).not.toContain("refreshToken")
    expect((await rpc(server, "auth.verifyWebauthnLogin", { method: "POST", headers: { ...browser, cookie: loginCookieHeader.split(";")[0]! }, input: loginInput })).statusCode).toBe(400)
  })
})
