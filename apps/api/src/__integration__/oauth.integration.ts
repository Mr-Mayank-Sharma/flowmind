import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { prisma, type OAuthSecurityAction } from "@flowmind/db"
import { AuthService, type OAuthProvider } from "@flowmind/auth"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"
import { totp } from "./totp"
import { createPasskeyAuthenticator } from "./webauthn-fixture"

const browser = { origin: process.env.APP_URL!, "x-flowmind-client": "browser" }
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const authSchema = z.object({ user: z.object({ id: z.string(), email: z.string() }), token: z.string() }).strict()
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let states: string[]
let email: string
let subject: string
let profile: Record<string, unknown>
let addresses: unknown
let token: unknown
const fetchFixture = vi.fn<typeof fetch>()

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => {
  identities = await createIdentityFixture()
  states = []
  email = `oauth-${identities.fixtureId}@example.invalid`
  subject = `subject-${identities.fixtureId}`
  profile = { sub: subject, email: email.toUpperCase(), email_verified: true, name: "OAuth fixture" }
  addresses = [{ email, primary: true, verified: true }]
  token = { access_token: "fixture-provider-token-not-a-real-credential", token_type: "bearer" }
  for (const name of ["GOOGLE", "GITHUB"]) {
    vi.stubEnv(`${name}_CLIENT_ID`, "fixture-client")
    vi.stubEnv(`${name}_CLIENT_SECRET`, "fixture-secret")
  }
  fetchFixture.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith("/token") || String(url).endsWith("/access_token")) return Response.json(token)
    if (String(url) === "https://api.github.com/user/emails?per_page=100") return Response.json(addresses)
    if (["https://openidconnect.googleapis.com/v1/userinfo", "https://api.github.com/user"].includes(String(url))) return Response.json(profile)
    throw new Error("Unexpected network request in OAuth fixture")
  })
  vi.stubGlobal("fetch", fetchFixture)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  const ownedUsers = await prisma.user.findMany({ where: { OR: [{ email }, { id: { in: [identities.alice.id, identities.bob.id, identities.admin.id] } }] }, select: { id: true } })
  await prisma.account.deleteMany({ where: { userId: { in: ownedUsers.map((user) => user.id) } } })
  await prisma.user.deleteMany({ where: { email } })
  await prisma.oAuthAttempt.deleteMany({ where: { stateHash: { in: states.map(hash) } } })
  await identities.dispose()
})
afterAll(async () => { await server.close(); closeRedis(); await prisma.$disconnect() })

async function start(provider: OAuthProvider = "google", headers = browser, access?: string, factor?: string) {
  const response = await rpc(server, access ? "auth.linkProvider" : "auth.ssoUrl", { method: "POST", headers, token: access,
    input: { provider, ...(access ? { currentPassword: identities.password, token: factor } : {}) } })
  return readAttempt(response, provider)
}

function readAttempt(response: Awaited<ReturnType<typeof rpc>>, provider: OAuthProvider) {
  const url = new URL(rpcData(response, z.object({ url: z.string() })).url)
  const state = url.searchParams.get("state")!
  states.push(state)
  const rawCookie = response.headers["set-cookie"]!
  const setCookie = (Array.isArray(rawCookie) ? rawCookie : [rawCookie]).find((value) => value.startsWith(`flowmind_oauth_${state}=`))!
  const cookie = setCookie.split(";")[0]!
  return { provider, state, cookie, url, setCookie }
}

function complete(attempt: Awaited<ReturnType<typeof start>>, changes: { cookie?: string; provider?: OAuthProvider; code?: string; error?: string; token?: string; purpose?: "login" | "link" | "security" } = {}) {
  return rpc(server, "auth.ssoCallback", { method: "POST", token: changes.token, headers: { ...browser, cookie: changes.cookie ?? attempt.cookie },
    input: { provider: changes.provider ?? attempt.provider, purpose: changes.purpose, state: attempt.state, code: changes.error ? undefined : changes.code ?? "fixture-code", error: changes.error } })
}

const enrollmentSchema = z.object({ kind: z.literal("mfa_enrollment"), enrollmentToken: z.string(), secret: z.string(), otpauthUrl: z.string(), expiresAt: z.string() }).strict()
const enrolledSchema = authSchema.extend({ recoveryCodes: z.array(z.string()).length(10) })

async function startSecurity(access: string, action: OAuthSecurityAction = "mfa_enroll", factor?: string, targetCredentialId?: string) {
  return readAttempt(await rpc(server, "auth.startProviderConfirmation", { method: "POST", token: access, headers: browser, input: { provider: "google", action, token: factor, targetCredentialId } }), "google")
}

const passkeyEnrollmentSchema = z.object({ kind: z.literal("passkey_enrollment"), options: z.object({ challenge: z.string() }).passthrough(), expiresAt: z.string() }).strict()

function passkeyEnrollment(response: Awaited<ReturnType<typeof rpc>>) {
  const setup = rpcData(response, passkeyEnrollmentSchema)
  const cookies = response.headers["set-cookie"] ?? []
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find((value) => value.startsWith(`flowmind_passkey_${setup.options.challenge}=`))!
  expect(cookie).toContain("HttpOnly")
  expect(cookie).toContain("SameSite=Lax")
  expect(JSON.stringify(cookies)).not.toContain("flowmind_refresh_v2=")
  return { ...setup, cookie: cookie.split(";")[0]! }
}

function verifyProviderPasskey(access: string, setup: ReturnType<typeof passkeyEnrollment>, device: ReturnType<typeof createPasskeyAuthenticator>) {
  return rpc(server, "auth.verifyWebauthn", { method: "POST", token: access, headers: { ...browser, cookie: setup.cookie },
    input: { credential: device.registration(setup.options.challenge) } })
}

describe("operation-bound provider passkey changes", () => {
  it("enrolls only after source proof and a cookie-bound device ceremony, replacing every old session", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const other = rpcData(await complete(await start()), authSchema)
    const attempt = await startSecurity(first.token, "passkey_enroll")
    const setup = passkeyEnrollment(await complete(attempt, { token: first.token, purpose: "security" }))
    const record = await prisma.webAuthnChallenge.findUniqueOrThrow({ where: { challenge: setup.options.challenge }, include: { account: true } })
    expect(record).toMatchObject({ userId: first.user.id, account: { provider: "google", providerAccountId: subject }, usedAt: null })
    expect(await prisma.webAuthnCredential.count({ where: { userId: first.user.id } })).toBe(0)
    const device = createPasskeyAuthenticator()
    expect((await verifyProviderPasskey(other.token, setup, device)).statusCode).toBe(400)
    const verified = rpcData(await verifyProviderPasskey(first.token, setup, device), authSchema)
    expect(verified.user).toEqual(first.user)
    expect(await prisma.webAuthnCredential.count({ where: { userId: first.user.id } })).toBe(1)
    for (const access of [first.token, other.token]) expect((await rpc(server, "auth.me", { token: access })).statusCode).toBe(401)
    expect((await rpc(server, "auth.me", { token: verified.token })).statusCode).toBe(200)
    expect((await verifyProviderPasskey(verified.token, setup, device)).statusCode).toBe(400)
    expect((await complete(attempt, { token: verified.token, purpose: "security" })).statusCode).toBe(403)
  })

  it.each(["expiry", "version", "password", "revocation", "source_removed", "source_unverified"] as const)("refuses %s after source confirmation but before passkey storage", async (change) => {
    const first = rpcData(await complete(await start()), authSchema)
    const setup = passkeyEnrollment(await complete(await startSecurity(first.token, "passkey_enroll"), { token: first.token, purpose: "security" }))
    if (change === "expiry") await prisma.webAuthnChallenge.update({ where: { challenge: setup.options.challenge }, data: { expiresAt: new Date(0) } })
    else if (change === "version") await prisma.user.update({ where: { id: first.user.id }, data: { authVersion: { increment: 1 } } })
    else if (change === "password") await prisma.user.update({ where: { id: first.user.id }, data: { passwordHash: identities.alice.passwordHash } })
    else if (change === "revocation") await prisma.authSession.updateMany({ where: { userId: first.user.id }, data: { revokedAt: new Date() } })
    else if (change === "source_removed") await prisma.account.deleteMany({ where: { userId: first.user.id } })
    else await prisma.account.updateMany({ where: { userId: first.user.id }, data: { verifiedAt: null } })
    const response = await verifyProviderPasskey(first.token, setup, createPasskeyAuthenticator())
    expect(response.statusCode).toBe(["version", "revocation"].includes(change) ? 401 : ["expiry", "source_removed"].includes(change) ? 400 : 403)
    expect(await prisma.webAuthnCredential.count({ where: { userId: first.user.id } })).toBe(0)
  })

  it("rejects another provider subject without creating a passkey authorization", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const attempt = await startSecurity(first.token, "passkey_enroll")
    profile.sub = `${subject}-other`
    expect((await complete(attempt, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    expect(await prisma.webAuthnChallenge.count({ where: { userId: first.user.id } })).toBe(0)
  })

  it("binds removal to an owned credential and consumes local factors once without disabling MFA", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const setup = passkeyEnrollment(await complete(await startSecurity(first.token, "passkey_enroll"), { token: first.token, purpose: "security" }))
    const enrolled = rpcData(await verifyProviderPasskey(first.token, setup, createPasskeyAuthenticator()), authSchema)
    const credential = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: first.user.id } })
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    await prisma.user.update({ where: { id: first.user.id }, data: { mfaEnabled: true, mfaSecret: secret } })
    const request = (action: string, id?: string, factor?: string) => rpc(server, "auth.startProviderConfirmation", { method: "POST", token: enrolled.token,
      headers: browser, input: { provider: "google", action, targetCredentialId: id, token: factor } })
    expect((await request("passkey_remove")).statusCode).toBe(400)
    expect((await request("passkey_enroll", credential.id)).statusCode).toBe(400)
    expect((await request("passkey_remove", identities.fixtureId)).statusCode).toBe(403)
    expect((await request("passkey_remove", credential.id, "invalid")).statusCode).toBe(403)
    const code = totp(secret)
    const attempt = await startSecurity(enrolled.token, "passkey_remove", code, credential.id)
    const stored = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) } })
    expect(stored).toMatchObject({ securityAction: "passkey_remove", targetCredentialId: credential.id })
    expect((await request("passkey_remove", credential.id, code)).statusCode).toBe(403)
    const removed = rpcData(await complete(attempt, { token: enrolled.token, purpose: "security" }), authSchema.extend({ kind: z.literal("complete") }))
    expect(await prisma.webAuthnCredential.count({ where: { userId: first.user.id } })).toBe(0)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(true)
    expect((await rpc(server, "auth.me", { token: enrolled.token })).statusCode).toBe(401)
    expect((await rpc(server, "auth.me", { token: removed.token })).statusCode).toBe(200)
  })

  it("requires a new local factor for enrollment and rechecks a removal target after provider exchange", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    await prisma.user.update({ where: { id: first.user.id }, data: { mfaEnabled: true, mfaSecret: secret } })
    expect((await rpc(server, "auth.startProviderConfirmation", { method: "POST", token: first.token, headers: browser,
      input: { provider: "google", action: "passkey_enroll", token: "invalid" } })).statusCode).toBe(403)
    const setup = passkeyEnrollment(await complete(await startSecurity(first.token, "passkey_enroll", totp(secret, Date.now() - 30_000)), { token: first.token, purpose: "security" }))
    const enrolled = rpcData(await verifyProviderPasskey(first.token, setup, createPasskeyAuthenticator()), authSchema)
    const credential = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: first.user.id } })
    const attempt = await startSecurity(enrolled.token, "passkey_remove", totp(secret), credential.id)
    await prisma.webAuthnCredential.delete({ where: { id: credential.id } })
    expect((await complete(attempt, { token: enrolled.token, purpose: "security" })).statusCode).toBe(400)
    expect((await rpc(server, "auth.me", { token: enrolled.token })).statusCode).toBe(200)
  })
})

function confirmEnrollment(access: string, enrollmentToken: string, code: string) {
  return rpc(server, "auth.confirmProviderMfa", { method: "POST", token: access, headers: browser, input: { enrollmentToken, token: code } })
}

describe("operation-bound provider confirmation for passwordless accounts", () => {
  it("refuses unauthenticated, native, cross-origin and password-account downgrade requests", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const input = { provider: "google", action: "mfa_enroll" }
    await prisma.account.create({ data: { userId: identities.alice.id, provider: "google", providerAccountId: subject, verifiedAt: new Date() } })
    expect((await rpc(server, "auth.startProviderConfirmation", { method: "POST", input, headers: browser })).statusCode).toBe(401)
    expect((await rpc(server, "auth.startProviderConfirmation", { method: "POST", input, token: access })).statusCode).toBe(403)
    expect((await rpc(server, "auth.startProviderConfirmation", { method: "POST", input, token: access, headers: { ...browser, origin: "https://attacker.invalid" } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.startProviderConfirmation", { method: "POST", input, token: access, headers: browser })).statusCode).toBe(403)
    expect(await prisma.oAuthAttempt.count({ where: { session: { userId: identities.alice.id } } })).toBe(0)
    expect(fetchFixture).not.toHaveBeenCalled()
  })

  it("does not accept missing or unverified source mappings and rejects unknown operations", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    await prisma.user.update({ where: { id: identities.alice.id }, data: { passwordHash: null } })
    const request = (action: string) => rpc(server, "auth.startProviderConfirmation", { method: "POST", token: access, headers: browser, input: { provider: "google", action } })
    expect((await request("mfa_enroll")).statusCode).toBe(403)
    const account = await prisma.account.create({ data: { userId: identities.alice.id, provider: "google", providerAccountId: subject } })
    expect((await request("mfa_enroll")).statusCode).toBe(403)
    expect((await request("all_security")).statusCode).toBe(400)
    expect((await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).verifiedAt).toBeNull()
    expect(fetchFixture).not.toHaveBeenCalled()
  })

  it("binds proof to the exact original session, purpose, provider and browser before consuming it", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const second = rpcData(await complete(await start()), authSchema)
    const other = (await login(server, identities.bob.email, identities.password)).token
    const attempt = await startSecurity(first.token)
    const stored = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) }, include: { account: true } })
    expect(stored).toMatchObject({ purpose: "security", securityAction: "mfa_enroll", authVersion: 0, account: { userId: first.user.id, providerAccountId: subject } })
    const calls = fetchFixture.mock.calls.length
    for (const changes of [{ token: second.token }, { token: other }, { token: first.token, cookie: "" }, { token: first.token, provider: "github" as const }, { token: first.token, purpose: "link" as const }]) {
      expect((await complete(attempt, { purpose: "security", ...changes })).statusCode).toBe(403)
    }
    expect((await complete(attempt, { purpose: "security" })).statusCode).toBe(401)
    expect((await complete(attempt, { token: first.token })).statusCode).toBe(401)
    expect(fetchFixture).toHaveBeenCalledTimes(calls)
    expect((await prisma.oAuthAttempt.findUniqueOrThrow({ where: { id: stored.id } })).usedAt).toBeNull()
    expect(rpcData(await complete(attempt, { token: first.token, purpose: "security" }), enrollmentSchema).kind).toBe("mfa_enrollment")
  })

  it("never substitutes another subject with the same verified email or promotes legacy identities", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const attempt = await startSecurity(first.token)
    profile.sub = "different-subject"
    profile.email = first.user.email
    await prisma.account.create({ data: { userId: first.user.id, provider: "google", providerAccountId: "different-subject" } })
    expect((await complete(attempt, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    expect(await prisma.providerMfaEnrollment.count({ where: { session: { userId: first.user.id } } })).toBe(0)
    expect(await prisma.account.count({ where: { userId: first.user.id, verifiedAt: { not: null } } })).toBe(1)
    expect((await rpc(server, "auth.me", { token: first.token })).statusCode).toBe(200)
  })

  it.each(["revoke", "expire", "version", "password", "source_removed", "source_unverified"] as const)("rechecks %s after the provider exchange", async (change) => {
    const first = rpcData(await complete(await start()), authSchema)
    const attempt = await startSecurity(first.token)
    fetchFixture.mockImplementationOnce(async () => {
      if (change === "version") await prisma.user.update({ where: { id: first.user.id }, data: { authVersion: { increment: 1 } } })
      else if (change === "password") await prisma.user.update({ where: { id: first.user.id }, data: { passwordHash: identities.alice.passwordHash } })
      else if (change === "source_removed") await prisma.account.deleteMany({ where: { userId: first.user.id } })
      else if (change === "source_unverified") await prisma.account.updateMany({ where: { userId: first.user.id }, data: { verifiedAt: null } })
      else await prisma.authSession.updateMany({ where: { userId: first.user.id }, data: change === "revoke" ? { revokedAt: new Date() } : { expiresAt: new Date(0) } })
      return Response.json(token)
    })
    expect((await complete(attempt, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    expect(await prisma.providerMfaEnrollment.count({ where: { session: { userId: first.user.id } } })).toBe(0)
    expect(await prisma.authSession.count({ where: { userId: first.user.id } })).toBe(1)
  })

  it("consumes provider failures without refreshing credentials and refuses expired, replayed or concurrent callbacks", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const expired = await startSecurity(first.token)
    await prisma.oAuthAttempt.update({ where: { stateHash: hash(expired.state) }, data: { expiresAt: new Date(0) } })
    expect((await complete(expired, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    const denied = await startSecurity(first.token)
    expect((await complete(denied, { token: first.token, purpose: "security", error: "secret-error" })).statusCode).toBe(400)
    const invalid = await startSecurity(first.token)
    fetchFixture.mockImplementationOnce(async () => Response.json({ error: "invalid-code" }))
    expect((await complete(invalid, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    expect((await complete(invalid, { token: first.token, purpose: "security" })).statusCode).toBe(403)
    const valid = await startSecurity(first.token)
    const responses = await Promise.all([complete(valid, { token: first.token, purpose: "security" }), complete(valid, { token: first.token, purpose: "security" })])
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 403])
    expect(await prisma.providerMfaEnrollment.count({ where: { session: { userId: first.user.id } } })).toBe(1)
    expect(fetchFixture).toHaveBeenCalledTimes(5)
  })

  it("encrypts enrollment secrets and atomically consumes setup before replacing every old family", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const second = rpcData(await complete(await start()), authSchema)
    const response = await complete(await startSecurity(first.token), { token: first.token, purpose: "security" })
    const setup = rpcData(response, enrollmentSchema)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(JSON.stringify(response.headers["set-cookie"])).not.toContain("flowmind_refresh_v2")
    const stored = await prisma.providerMfaEnrollment.findUniqueOrThrow({ where: { tokenHash: hash(setup.enrollmentToken) } })
    expect(stored.secret).toMatch(/^mfa:v1:/)
    expect(JSON.stringify(stored)).not.toContain(setup.secret)
    expect(JSON.stringify(stored)).not.toContain(setup.enrollmentToken)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(false)
    const verified = rpcData(await confirmEnrollment(first.token, setup.enrollmentToken, totp(setup.secret)), enrolledSchema)
    expect(verified.user).toEqual(first.user)
    expect((await prisma.providerMfaEnrollment.findUniqueOrThrow({ where: { id: stored.id } })).usedAt).not.toBeNull()
    expect(await prisma.authSession.count({ where: { userId: first.user.id, revokedAt: null } })).toBe(1)
    for (const access of [first.token, second.token]) expect((await rpc(server, "auth.me", { token: access })).statusCode).toBe(401)
    expect((await rpc(server, "auth.me", { token: verified.token })).statusCode).toBe(200)
    expect((await confirmEnrollment(verified.token, setup.enrollmentToken, totp(setup.secret))).statusCode).toBe(403)
    const codes = await prisma.mfaRecoveryCode.findMany({ where: { userId: first.user.id } })
    expect(codes).toHaveLength(10)
    for (const code of verified.recoveryCodes) expect(JSON.stringify(codes)).not.toContain(code)
  })

  it("binds final enrollment to a browser, opaque token, source identity and original family", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const second = rpcData(await complete(await start()), authSchema)
    const setup = rpcData(await complete(await startSecurity(first.token), { token: first.token, purpose: "security" }), enrollmentSchema)
    const code = totp(setup.secret)
    expect((await rpc(server, "auth.confirmProviderMfa", { method: "POST", token: first.token, input: { enrollmentToken: setup.enrollmentToken, token: code } })).statusCode).toBe(403)
    expect((await confirmEnrollment(second.token, setup.enrollmentToken, code)).statusCode).toBe(403)
    expect((await confirmEnrollment(first.token, setup.enrollmentToken.split(".")[0] + "." + randomBytes(32).toString("base64url"), code)).statusCode).toBe(403)
    await prisma.account.updateMany({ where: { userId: first.user.id }, data: { verifiedAt: null } })
    expect((await confirmEnrollment(first.token, setup.enrollmentToken, code)).statusCode).toBe(403)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(false)
  })

  it.each(["expiry", "version", "password", "revocation", "source_removed"] as const)("refuses %s between source confirmation and final MFA enrollment", async (change) => {
    const first = rpcData(await complete(await start()), authSchema)
    const setup = rpcData(await complete(await startSecurity(first.token), { token: first.token, purpose: "security" }), enrollmentSchema)
    if (change === "expiry") await prisma.providerMfaEnrollment.updateMany({ where: { tokenHash: hash(setup.enrollmentToken) }, data: { expiresAt: new Date(0) } })
    else if (change === "version") await prisma.user.update({ where: { id: first.user.id }, data: { authVersion: { increment: 1 } } })
    else if (change === "password") await prisma.user.update({ where: { id: first.user.id }, data: { passwordHash: identities.alice.passwordHash } })
    else if (change === "revocation") await prisma.authSession.updateMany({ where: { userId: first.user.id }, data: { revokedAt: new Date() } })
    else await prisma.account.deleteMany({ where: { userId: first.user.id } })
    expect((await confirmEnrollment(first.token, setup.enrollmentToken, totp(setup.secret))).statusCode).toBe(["version", "revocation"].includes(change) ? 401 : 403)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(false)
  })

  it("commits invalid enrollment-factor counters and lockout rather than rolling them back", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const setup = rpcData(await complete(await startSecurity(first.token), { token: first.token, purpose: "security" }), enrollmentSchema)
    const invalid = Array.from({ length: 4 }, (_, index) => String(index).padStart(6, "0")).find((code) => ![-30_000, 0, 30_000].some((offset) => totp(setup.secret, Date.now() + offset) === code))!
    for (let i = 0; i < 5; i++) expect((await confirmEnrollment(first.token, setup.enrollmentToken, invalid)).statusCode).toBe(400)
    expect(await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).toMatchObject({ mfaEnabled: false, mfaFailedAttempts: 5, mfaLockedUntil: expect.any(Date) })
    expect((await confirmEnrollment(first.token, setup.enrollmentToken, totp(setup.secret))).statusCode).toBe(400)
  })

  it("serializes competing enrollment completions to one new family and one set of recovery codes", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const attempts = await Promise.all([startSecurity(first.token), startSecurity(first.token)])
    const setups = await Promise.all(attempts.map(async (attempt) => rpcData(await complete(attempt, { token: first.token, purpose: "security" }), enrollmentSchema)))
    const results = await Promise.all(setups.map((setup) => confirmEnrollment(first.token, setup.enrollmentToken, totp(setup.secret))))
    expect(results.filter((response) => response.statusCode === 200)).toHaveLength(1)
    expect(results.filter((response) => [401, 403].includes(response.statusCode))).toHaveLength(1)
    expect(await prisma.authSession.count({ where: { userId: first.user.id, revokedAt: null } })).toBe(1)
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: first.user.id } })).toBe(10)
    expect(await prisma.providerMfaEnrollment.count({ where: { session: { userId: first.user.id }, usedAt: { not: null } } })).toBe(1)
  })

  it("requires an unused local factor for disabling MFA and applies only the stored operation", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const setup = rpcData(await complete(await startSecurity(first.token), { token: first.token, purpose: "security" }), enrollmentSchema)
    const enabled = rpcData(await confirmEnrollment(first.token, setup.enrollmentToken, totp(setup.secret)), enrolledSchema)
    const request = (code?: string) => rpc(server, "auth.startProviderConfirmation", { method: "POST", token: enabled.token, headers: browser, input: { provider: "google", action: "mfa_disable", token: code } })
    expect((await request()).statusCode).toBe(403)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaFailedAttempts).toBe(1)
    const attempt = readAttempt(await request(enabled.recoveryCodes[0]), "google")
    expect((await request(enabled.recoveryCodes[0])).statusCode).toBe(403)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(true)
    const response = await rpc(server, "auth.ssoCallback", { method: "POST", token: enabled.token, headers: { ...browser, cookie: attempt.cookie }, input: { provider: "google", purpose: "security", state: attempt.state, code: "fixture-code", action: "link_github" } })
    const disabled = rpcData(response, authSchema.extend({ kind: z.literal("complete") }))
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).mfaEnabled).toBe(false)
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: first.user.id } })).toBe(0)
    expect((await rpc(server, "auth.me", { token: enabled.token })).statusCode).toBe(401)
    expect((await rpc(server, "auth.me", { token: disabled.token })).statusCode).toBe(200)
    expect(await prisma.account.count({ where: { userId: first.user.id } })).toBe(1)
  })

  it("starts only the stored target-provider link after proving the existing verified source", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const source = await startSecurity(first.token, "link_github")
    const response = await complete(source, { token: first.token, purpose: "security" })
    expect(rpcData(response, z.object({ kind: z.literal("provider_link"), provider: z.literal("github"), url: z.string() }).strict()).provider).toBe("github")
    const target = readAttempt(response, "github")
    const stored = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(target.state) } })
    expect(stored).toMatchObject({ purpose: "link", securityAction: null, accountId: expect.any(String) })
    expect(await prisma.account.count({ where: { userId: first.user.id } })).toBe(1)
    profile = { id: 123456789 }
    const linked = rpcData(await complete(target, { token: first.token, purpose: "link" }), authSchema)
    expect(linked.user).toEqual(first.user)
    expect(await prisma.account.count({ where: { userId: first.user.id, verifiedAt: { not: null } } })).toBe(2)
    expect((await rpc(server, "auth.me", { token: first.token })).statusCode).toBe(401)
    expect((await complete(target, { token: linked.token, purpose: "link" })).statusCode).toBe(403)
  })

  it("refuses target linking when the source mapping loses verification after its proof", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const target = readAttempt(await complete(await startSecurity(first.token, "link_github"), { token: first.token, purpose: "security" }), "github")
    await prisma.account.updateMany({ where: { userId: first.user.id }, data: { verifiedAt: null } })
    profile = { id: 123456789 }
    expect((await complete(target, { token: first.token, purpose: "link" })).statusCode).toBe(403)
    expect(await prisma.account.count({ where: { userId: first.user.id } })).toBe(1)
    expect((await rpc(server, "auth.me", { token: first.token })).statusCode).toBe(200)
  })
})

describe("explicit reauthenticated OAuth linking", () => {
  it("requires a trusted authenticated browser and correct independent password", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const input = { provider: "google", currentPassword: identities.password }
    expect((await rpc(server, "auth.linkProvider", { method: "POST", headers: browser, input })).statusCode).toBe(401)
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, input })).statusCode).toBe(403)
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, headers: { ...browser, origin: "https://attacker.invalid" }, input })).statusCode).toBe(403)
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, headers: browser, input: { ...input, currentPassword: "incorrect" } })).statusCode).toBe(403)
    await prisma.user.update({ where: { id: identities.alice.id }, data: { passwordHash: null } })
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, headers: browser, input })).statusCode).toBe(403)
    expect(fetchFixture).not.toHaveBeenCalled()
    expect(await prisma.oAuthAttempt.count({ where: { session: { userId: identities.alice.id } } })).toBe(0)
  })

  it("binds linking to purpose and the initiating durable session, not merely the same user", async () => {
    const original = await login(server, identities.alice.email, identities.password)
    const second = await login(server, identities.alice.email, identities.password)
    const other = await login(server, identities.bob.email, identities.password)
    const attempt = await start("google", browser, original.token)
    const stored = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) }, include: { session: true } })
    expect(stored).toMatchObject({ purpose: "link", authVersion: identities.alice.authVersion, session: { userId: identities.alice.id } })
    for (const changes of [{ token: original.token }, { purpose: "link" as const }, { token: second.token, purpose: "link" as const }, { token: other.token, purpose: "link" as const }]) {
      expect((await complete(attempt, changes)).statusCode).toBe(changes.purpose === "link" && changes.token ? 403 : 401)
    }
    expect(fetchFixture).not.toHaveBeenCalled()
    expect((await prisma.oAuthAttempt.findUniqueOrThrow({ where: { id: stored.id } })).usedAt).toBeNull()
    const result = rpcData(await complete(attempt, { token: original.token, purpose: "link" }), authSchema)
    expect(result.user.id).toBe(identities.alice.id)
    expect(result.user.email).toBe(identities.alice.email)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
    for (const access of [original.token, second.token]) expect((await rpc(server, "auth.me", { token: access })).statusCode).toBe(401)
    expect((await rpc(server, "auth.me", { token: result.token })).statusCode).toBe(200)
    expect((await rpc(server, "auth.refresh", { method: "POST", input: { refreshToken: original.refreshToken } })).statusCode).toBe(401)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id, revokedAt: null } })).toBe(1)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).authVersion).toBe(identities.alice.authVersion + 1)
  })

  it("cannot use a login attempt for linking", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempt = await start()
    expect((await complete(attempt, { token: access, purpose: "link" })).statusCode).toBe(403)
    expect(fetchFixture).not.toHaveBeenCalled()
    expect((await complete(attempt)).statusCode).toBe(200)
  })

  it.each([false, true])("never transfers another user's identity even when legacy (%s)", async (verified) => {
    const account = await prisma.account.create({ data: { userId: identities.bob.id, provider: "google", providerAccountId: subject, verifiedAt: verified ? new Date() : null } })
    profile.email = identities.alice.email
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempt = await start("google", browser, access)
    expect((await complete(attempt, { token: access, purpose: "link" })).statusCode).toBe(409)
    expect(await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).toEqual(account)
    expect((await rpc(server, "auth.me", { token: access })).statusCode).toBe(200)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).authVersion).toBe(identities.alice.authVersion)
  })

  it("recovers only the same owner's exact legacy identity after both independent password and provider proof", async () => {
    const account = await prisma.account.create({ data: { userId: identities.alice.id, provider: "google", providerAccountId: subject, accessToken: "obsolete-fixture", refreshToken: "obsolete-fixture", idToken: "obsolete-fixture" } })
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempt = await start("google", browser, access)
    const result = rpcData(await complete(attempt, { token: access, purpose: "link" }), authSchema)
    expect(result.user.id).toBe(identities.alice.id)
    expect(await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ userId: identities.alice.id, verifiedAt: expect.any(Date), accessToken: null, refreshToken: null, idToken: null })
    const signedIn = rpcData(await complete(await start()), authSchema)
    expect(signedIn.user.id).toBe(identities.alice.id)
    const duplicate = await start("google", browser, result.token)
    expect((await complete(duplicate, { token: result.token, purpose: "link" })).statusCode).toBe(409)
    expect(await prisma.account.count({ where: { userId: identities.alice.id } })).toBe(1)
  })

  it("requires and consumes a fresh factor before creating a link attempt for an MFA account", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    await prisma.user.update({ where: { id: identities.alice.id }, data: { mfaEnabled: true, mfaSecret: secret } })
    const input = { provider: "google", currentPassword: identities.password }
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, headers: browser, input })).statusCode).toBe(403)
    const code = totp(secret)
    const attempt = await start("google", browser, access, code)
    expect((await rpc(server, "auth.linkProvider", { method: "POST", token: access, headers: browser, input: { ...input, token: code } })).statusCode).toBe(403)
    expect(rpcData(await complete(attempt, { token: access, purpose: "link" }), authSchema).user.id).toBe(identities.alice.id)
  })

  it("distinguishes a consumed provider failure from expired access so browsers cannot refresh and replay it", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempt = await start("google", browser, access)
    token = { error: "invalid-code" }
    expect((await complete(attempt, { token: access, purpose: "link" })).statusCode).toBe(403)
    expect((await complete(attempt, { token: access, purpose: "link" })).statusCode).toBe(403)
    expect(fetchFixture).toHaveBeenCalledTimes(1)
    expect((await rpc(server, "auth.me", { token: access })).statusCode).toBe(200)
    expect(await prisma.account.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect((await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) } })).usedAt).not.toBeNull()
  })

  it.each(["revoke", "expire", "version"] as const)("refuses %s during the provider exchange before changing identity or issuing credentials", async (change) => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempt = await start("google", browser, access)
    fetchFixture.mockImplementationOnce(async () => {
      if (change === "version") await prisma.user.update({ where: { id: identities.alice.id }, data: { authVersion: { increment: 1 } } })
      else await prisma.authSession.updateMany({ where: { userId: identities.alice.id }, data: change === "revoke" ? { revokedAt: new Date() } : { expiresAt: new Date(0) } })
      return Response.json(token)
    })
    expect((await complete(attempt, { token: access, purpose: "link" })).statusCode).toBe(403)
    expect(await prisma.account.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(1)
    expect((await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) } })).usedAt).not.toBeNull()
  })

  it("serializes competing link callbacks to one identity change and replacement family", async () => {
    const access = (await login(server, identities.alice.email, identities.password)).token
    const attempts = await Promise.all([start("google", browser, access), start("google", browser, access)])
    const results = await Promise.all(attempts.map((attempt) => complete(attempt, { token: access, purpose: "link" })))
    expect(results.filter((result) => result.statusCode === 200)).toHaveLength(1)
    expect(results.filter((result) => [401, 403].includes(result.statusCode))).toHaveLength(1)
    expect(await prisma.account.count({ where: { userId: identities.alice.id } })).toBe(1)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id, revokedAt: null } })).toBe(1)
  })

  it("atomically resolves attempts from different owners without merging or transferring an identity", async () => {
    const owners = [identities.alice, identities.bob]
    const access = await Promise.all(owners.map((owner) => login(server, owner.email, identities.password)))
    const attempts = await Promise.all(access.map((value) => start("google", browser, value.token)))
    const results = await Promise.all(attempts.map((attempt, index) => complete(attempt, { token: access[index]!.token, purpose: "link" })))
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409])
    const winner = results.findIndex((result) => result.statusCode === 200)
    expect((await prisma.account.findUniqueOrThrow({ where: { provider_providerAccountId: { provider: "google", providerAccountId: subject } } })).userId).toBe(owners[winner]!.id)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("reports status without returning passwords, identity subjects or provider credentials", async () => {
    await prisma.account.create({ data: { userId: identities.alice.id, provider: "google", providerAccountId: subject, accessToken: "private-fixture" } })
    const access = (await login(server, identities.alice.email, identities.password)).token
    const response = await rpc(server, "auth.linkedProviders", { token: access })
    const status = rpcData(response, z.object({ passwordAvailable: z.boolean(), mfaEnabled: z.boolean(), providers: z.array(z.object({ id: z.string(), name: z.string(), configured: z.boolean(), linked: z.boolean(), legacy: z.boolean() }).strict()) }).strict())
    expect(status.providers[0]).toMatchObject({ id: "google", linked: false, legacy: true })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).not.toContain(subject)
    expect(response.body).not.toContain("private-fixture")
  })
})

describe("verified browser-bound OAuth", () => {
  it("lists only providers with both credentials and rejects native/cross-origin initiation", async () => {
    vi.stubEnv("GITHUB_CLIENT_SECRET", "")
    const providers = rpcData(await rpc(server, "auth.ssoProviders"), z.array(z.object({ id: z.string(), name: z.string() })))
    expect(providers.map((entry) => entry.id)).toEqual(["google"])
    expect((await rpc(server, "auth.ssoUrl", { method: "POST", input: { provider: "google" } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.ssoUrl", { method: "POST", headers: { ...browser, origin: "https://attacker.invalid" }, input: { provider: "google" } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.ssoUrl", { method: "POST", headers: browser, input: { provider: "github" } })).statusCode).toBe(412)
    expect((await rpc(server, "auth.ssoUrl", { headers: browser, input: { provider: "google" } })).statusCode).toBe(405)
    expect(fetchFixture).not.toHaveBeenCalled()
  })

  it("stores only hashes, binds S256 to an HttpOnly cookie, uses identical redirect and persists no provider tokens", async () => {
    const attempt = await start()
    expect(attempt.setCookie).toContain("Path=/trpc/auth.ssoCallback; Max-Age=600; HttpOnly; SameSite=Lax")
    expect(attempt.setCookie).not.toContain("Domain=")
    const verifier = attempt.cookie.split("=")[1]!
    expect(attempt.url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"))
    expect(attempt.url.searchParams.get("code_challenge_method")).toBe("S256")
    const stored = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(attempt.state) } })
    expect(stored.bindingHash).toBe(hash(verifier))
    expect(JSON.stringify(stored)).not.toContain(verifier)
    expect(JSON.stringify(stored)).not.toContain(attempt.state)
    const response = await complete(attempt)
    const data = rpcData(response, authSchema)
    expect(data.user.email).toBe(email)
    const cookies = [response.headers["set-cookie"]].flat().join(";")
    expect(cookies).toContain(`flowmind_oauth_${attempt.state}=;`)
    expect(cookies).toContain("flowmind_refresh_v2=")
    expect(response.headers["cache-control"]).toBe("no-store")
    const body = fetchFixture.mock.calls[0]![1]!.body as URLSearchParams
    expect(body.get("code_verifier")).toBe(verifier)
    expect(body.get("redirect_uri")).toBe(attempt.url.searchParams.get("redirect_uri"))
    expect(body.get("redirect_uri")).toBe(`${process.env.APP_URL}/auth/callback/google`)
    for (const [, init] of fetchFixture.mock.calls) {
      expect(init?.redirect).toBe("error")
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
    const account = await prisma.account.findFirstOrThrow({ where: { userId: data.user.id } })
    expect(account.verifiedAt).toBeInstanceOf(Date)
    for (const field of [account.accessToken, account.refreshToken, account.idToken]) expect(field).toBeNull()
    expect((await rpc(server, "auth.me", { token: data.token })).statusCode).toBe(200)
  })

  it("rejects missing, swapped and ambiguous browser bindings without burning a valid attempt", async () => {
    const first = await start()
    const second = await start()
    for (const cookie of ["", second.cookie, `${first.cookie}; ${first.cookie}`, `${first.cookie.split("=")[0]}=${randomBytes(32).toString("base64url")}`]) {
      expect((await complete(first, { cookie })).statusCode).toBe(401)
    }
    expect((await complete(first, { provider: "github" })).statusCode).toBe(401)
    expect(fetchFixture).not.toHaveBeenCalled()
    expect((await complete(first)).statusCode).toBe(200)
    expect((await complete(second)).statusCode).toBe(200)
  })

  it("sets and clears production attempt cookies with Secure and the exact HTTPS callback origin", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("APP_URL", "https://app.flowmind.test")
    const headers = { ...browser, origin: "https://app.flowmind.test" }
    const attempt = await start("google", headers)
    expect(attempt.setCookie).toContain("; Secure")
    expect(attempt.url.searchParams.get("redirect_uri")).toBe("https://app.flowmind.test/auth/callback/google")
    const response = await rpc(server, "auth.ssoCallback", { method: "POST", headers: { ...headers, cookie: attempt.cookie }, input: { provider: "google", state: attempt.state, error: "access_denied" } })
    expect(response.statusCode).toBe(400)
    expect(response.headers["set-cookie"]).toContain("Max-Age=0; HttpOnly; SameSite=Lax; Secure")
    expect(fetchFixture).not.toHaveBeenCalled()
  })

  it("consumes a callback once under concurrency and refuses expiry and replay", async () => {
    const attempt = await start()
    const responses = await Promise.all([complete(attempt), complete(attempt)])
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 401])
    expect(fetchFixture).toHaveBeenCalledTimes(2)
    expect((await complete(attempt)).statusCode).toBe(401)
    const expired = await start()
    await prisma.oAuthAttempt.update({ where: { stateHash: hash(expired.state) }, data: { expiresAt: new Date(0) } })
    expect((await complete(expired)).statusCode).toBe(401)
    expect(await prisma.authSession.count({ where: { user: { email } } })).toBe(1)
  })

  it("consumes provider denial without echoing provider errors or exchanging a code", async () => {
    const attempt = await start()
    const denied = await complete(attempt, { error: "untrusted-provider-error" })
    expect(denied.statusCode).toBe(400)
    expect(denied.body).not.toContain("untrusted-provider-error")
    expect((await complete(attempt)).statusCode).toBe(401)
    expect(fetchFixture).not.toHaveBeenCalled()
  })

  it.each([false, "true", undefined])("rejects unverified Google email (%s)", async (verified) => {
    profile.email_verified = verified
    expect((await complete(await start())).statusCode).toBe(401)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("uses GitHub's verified primary email endpoint, never the public profile or a fabricated login email", async () => {
    profile = { id: 123456789, login: "not-an-email", email: identities.bob.email }
    const result = rpcData(await complete(await start("github")), authSchema)
    expect(result.user.email).toBe(email)
    expect(result.user.id).not.toBe(identities.bob.id)
    expect(fetchFixture).toHaveBeenCalledTimes(3)
  })

  it.each([
    { emails: [] }, { emails: [{ primary: true, verified: false, email: "unverified@example.invalid" }] },
    { emails: [{ primary: false, verified: true, email: "secondary@example.invalid" }] },
  ])("rejects GitHub without a verified primary address (%j)", async ({ emails }) => {
    profile = { id: 123456789, login: "unverified", email }
    addresses = emails
    expect((await complete(await start("github"))).statusCode).toBe(401)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("refuses implicit email linking even for a verified email and preserves the existing account", async () => {
    profile.email = identities.alice.email.toUpperCase()
    const response = await complete(await start())
    expect(response.statusCode).toBe(409)
    expect(await prisma.account.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(0)
    expect(await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).toEqual(identities.alice)
  })

  it("rejects malformed subjects and unsupported provider email addresses", async () => {
    for (const sub of ["", 123, "x".repeat(256)]) {
      profile.sub = sub
      expect((await complete(await start())).statusCode).toBe(401)
    }
    profile.sub = subject
    for (const address of [null, "not-an-email", "unicode-é@example.invalid"]) {
      profile.email = address
      expect((await complete(await start())).statusCode).toBe(401)
    }
    for (const id of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, "123"]) {
      profile = { id }
      expect((await complete(await start("github"))).statusCode).toBe(401)
    }
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("rejects ambiguous verified primary GitHub emails", async () => {
    profile = { id: 123456789 }
    addresses = [{ email, primary: true, verified: true }, { email: identities.bob.email, primary: true, verified: true }]
    expect((await complete(await start("github"))).statusCode).toBe(401)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("does not promote unsafe legacy links to verified identities", async () => {
    const account = await prisma.account.create({ data: { userId: identities.alice.id, provider: "google", providerAccountId: subject } })
    expect((await complete(await start())).statusCode).toBe(409)
    expect((await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).verifiedAt).toBeNull()
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(0)
  })

  it("resolves identity by stable provider subject without changing or merging local emails", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    profile.email = identities.bob.email
    const second = rpcData(await complete(await start()), authSchema)
    expect(second.user).toEqual(first.user)
    expect(second.user.email).toBe(email)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.bob.id } })).email).toBe(identities.bob.email)
  })

  it("atomically creates one account/user when two independent provider callbacks race", async () => {
    const attempts = await Promise.all([start(), start()])
    const responses = await Promise.all(attempts.map((attempt) => complete(attempt)))
    const users = responses.map((response) => rpcData(response, authSchema).user.id)
    expect(new Set(users).size).toBe(1)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    expect(await prisma.account.count({ where: { provider: "google", providerAccountId: subject } })).toBe(1)
  })

  it.each(["same_verified_subject", "different_subject", "unverified_subject"] as const)("rechecks only the exact verified subject after a stale identity read: %s", async (change) => {
    const winner = await prisma.user.create({ data: { email, accounts: { create: { provider: "google",
      providerAccountId: change === "different_subject" ? `${subject}-other` : subject,
      verifiedAt: change === "unverified_subject" ? null : new Date() } } } })
    vi.spyOn(prisma.account, "findUnique").mockResolvedValueOnce(null)
    const response = await complete(await start())
    if (change === "same_verified_subject") expect(rpcData(response, authSchema).user.id).toBe(winner.id)
    else expect(response.statusCode).toBe(409)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    expect(await prisma.account.count({ where: { userId: winner.id } })).toBe(1)
  })

  it("requires local MFA after verified OAuth and issues nothing before factor completion", async () => {
    const first = rpcData(await complete(await start()), authSchema)
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    await prisma.user.update({ where: { id: first.user.id }, data: { mfaEnabled: true, mfaSecret: secret, authVersion: { increment: 1 } } })
    const response = await complete(await start())
    const challenge = rpcData(response, z.object({ mfaRequired: z.literal(true), challengeToken: z.string(), expiresAt: z.string() }).strict())
    expect(JSON.stringify(response.headers["set-cookie"])).not.toContain("flowmind_refresh_v2")
    expect(await prisma.authSession.count({ where: { userId: first.user.id } })).toBe(1)
    const factor = await rpc(server, "auth.completeMfa", { method: "POST", headers: browser, input: { challengeToken: challenge.challengeToken, code: totp(secret) } })
    expect(rpcData(factor, authSchema).user.id).toBe(first.user.id)
  })

  it.each([{}, { error: "secret-provider-error", access_token: "fixture", token_type: "bearer" }, { access_token: "fixture", token_type: "mac" }])("fails closed on an invalid token response (%j)", async (result) => {
    token = result
    const response = await complete(await start())
    expect(response.statusCode).toBe(401)
    expect(response.body).not.toContain("secret-provider-error")
    expect(fetchFixture).toHaveBeenCalledTimes(1)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("fails closed on transport and malformed/oversized provider responses; attempts stay consumed", async () => {
    for (const response of [null, new Response("not-json"), new Response("x".repeat(65_537)), new Response("failure", { status: 500 })]) {
      fetchFixture.mockImplementationOnce(async () => { if (response) return response; throw new Error("transport-secret") })
      const attempt = await start()
      const denied = await complete(attempt)
      expect(denied.statusCode).toBe(401)
      expect(denied.body).not.toContain("transport-secret")
      expect((await complete(attempt)).statusCode).toBe(401)
    }
  })

  it("does not fall back to process memory when the durable state store fails", async () => {
    const attempt = await start()
    vi.spyOn(prisma.oAuthAttempt, "updateMany").mockRejectedValueOnce(new Error("fixture database unavailable"))
    expect((await complete(attempt)).statusCode).toBe(500)
    expect(fetchFixture).not.toHaveBeenCalled()
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("the shared package exchanges a code rather than accepting fabricated profile fields", async () => {
    token = { error: "bad-code" }
    await expect(AuthService.oauth2Login({ provider: "google", code: "invalid", redirectUri: `${process.env.APP_URL}/auth/callback/google`, codeVerifier: "fixture" })).rejects.toThrow("Provider verification failed")
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })
})
