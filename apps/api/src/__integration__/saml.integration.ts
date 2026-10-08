import { createHash, randomBytes } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { parseSamlConfig, samlConfigHash } from "@flowmind/auth"
import { samlTestConfig, samlTestResponse } from "@flowmind/auth/src/__tests__/fixtures/saml"
import { SAML_ACS_PATH, SAML_FORM_LIMIT } from "../lib/saml-attempt"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"
import { totp } from "./totp"

const browser = { origin: process.env.APP_URL!, "x-flowmind-client": "browser" }
const idpOrigin = new URL(samlTestConfig.idpSsoUrl).origin
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const authSchema = z.object({ user: z.object({ id: z.string(), email: z.string() }), token: z.string() }).strict()
const challengeSchema = z.object({ mfaRequired: z.literal(true), challengeToken: z.string(), expiresAt: z.string() }).strict()
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let email: string
let subject: string

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => {
  identities = await createIdentityFixture()
  email = `saml-${identities.fixtureId}@example.invalid`
  subject = `subject-${identities.fixtureId}`
  await prisma.org.updateMany({ where: { id: { in: [identities.orgA.id, identities.orgB.id] } }, data: { samlConfig: samlTestConfig } })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await prisma.orgMember.deleteMany({ where: { user: { email } } })
  await prisma.user.deleteMany({ where: { email } })
  await identities.dispose()
})
afterAll(async () => { await server.close(); closeRedis(); await prisma.$disconnect() })

async function start(options: { orgId?: string; access?: string; password?: string; factor?: string } = {}) {
  const response = await rpc(server, options.access ? "auth.linkSaml" : "auth.samlLogin", {
    method: "POST", headers: browser, token: options.access,
    input: { orgId: options.orgId ?? identities.orgA.id,
      ...(options.access ? { currentPassword: options.password ?? identities.password, token: options.factor } : {}) },
  })
  const result = rpcData(response, z.object({ url: z.string().url(), relayState: z.string() }).strict())
  const url = new URL(result.url)
  expect(url.searchParams.get("RelayState")).toBe(result.relayState)
  const raw = response.headers["set-cookie"]!
  const setCookie = (Array.isArray(raw) ? raw : [raw]).find((value) => value.startsWith(`flowmind_saml_${result.relayState}=`))!
  const stored = await prisma.samlAttempt.findUniqueOrThrow({ where: { stateHash: hash(result.relayState) } })
  return { state: result.relayState, cookie: setCookie.split(";")[0]!, setCookie, url, stored, response }
}
type Attempt = Awaited<ReturnType<typeof start>>
type ResponseChanges = Omit<Parameters<typeof samlTestResponse>[0], "binding">

function signedResponse(attempt: Attempt, changes: ResponseChanges = {}) {
  return samlTestResponse({ binding: { orgId: attempt.stored.orgId, requestId: attempt.stored.requestId,
    createdAt: attempt.stored.createdAt, acsUrl: attempt.stored.acsUrl }, email, subject, ...changes })
}

function postAssertion(attempt: Attempt, assertion = signedResponse(attempt), origin: string | null = idpOrigin) {
  return server.inject({ method: "POST", url: SAML_ACS_PATH,
    headers: { "content-type": "application/x-www-form-urlencoded", ...(origin === null ? {} : { origin }) },
    payload: new URLSearchParams({ SAMLResponse: assertion, RelayState: attempt.state }).toString() })
}

async function stage(attempt: Attempt, changes: ResponseChanges = {}) {
  const assertion = signedResponse(attempt, changes)
  const response = await postAssertion(attempt, assertion)
  expect(response.statusCode, response.body).toBe(303)
  const location = new URL(String(response.headers.location))
  const params = new URLSearchParams(location.hash.slice(1))
  expect(params.get("state")).toBe(attempt.state)
  const handoffToken = z.string().regex(/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/).parse(params.get("handoffToken"))
  return { attempt, assertion, handoffToken, location, response }
}
type Handoff = Awaited<ReturnType<typeof stage>>

function complete(handoff: Handoff, changes: { cookie?: string; state?: string; handoffToken?: string; purpose?: "login" | "link"; access?: string; headers?: Record<string, string> } = {}) {
  return rpc(server, "auth.samlCallback", { method: "POST", token: changes.access,
    headers: { ...browser, cookie: changes.cookie ?? handoff.attempt.cookie, ...changes.headers },
    input: { state: changes.state ?? handoff.attempt.state, handoffToken: changes.handoffToken ?? handoff.handoffToken, purpose: changes.purpose ?? "login" } })
}

const storedAttempt = (attempt: Attempt) => prisma.samlAttempt.findUniqueOrThrow({ where: { id: attempt.stored.id } })
const aliceLogin = async () => (await login(server, identities.alice.email, identities.password)).token
const me = (token: string) => rpc(server, "auth.me", { token })

describe("durable SAML browser transport", () => {
  it("requires a trusted browser and a configured organization before creating an attempt", async () => {
    const input = { orgId: identities.orgA.id }
    expect((await rpc(server, "auth.samlLogin", { method: "POST", input })).statusCode).toBe(403)
    expect((await rpc(server, "auth.samlLogin", { method: "POST", input, headers: { ...browser, origin: "https://attacker.invalid" } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.samlLogin", { input, headers: browser })).statusCode).toBe(405)
    expect((await rpc(server, "auth.samlLogin", { method: "POST", input: { orgId: "../other" }, headers: browser })).statusCode).toBe(400)
    expect((await rpc(server, "auth.samlLogin", { method: "POST", input: { orgId: "missing-org" }, headers: browser })).statusCode).toBe(403)
    await prisma.org.update({ where: { id: identities.orgA.id }, data: { samlConfig: {} } })
    expect((await rpc(server, "auth.samlLogin", { method: "POST", input, headers: browser })).statusCode).toBe(412)
    expect(await prisma.samlAttempt.count({ where: { orgId: identities.orgA.id } })).toBe(0)
  })

  it("stores only hashed browser proofs and binds the signed request to its durable configuration and ACS", async () => {
    const first = await start()
    const second = await start()
    const verifier = first.cookie.split("=")[1]!
    expect(first.setCookie).toContain("HttpOnly; SameSite=Lax")
    expect(first.setCookie).toContain("Path=/trpc/auth.samlCallback; Max-Age=600")
    expect(first.response.headers["cache-control"]).toBe("no-store")
    expect(first.stored).toMatchObject({ purpose: "login", sessionId: null, authVersion: null,
      stateHash: hash(first.state), bindingHash: hash(verifier), configHash: samlConfigHash(parseSamlConfig(samlTestConfig)),
      handoffHash: null, responseCiphertext: null, usedAt: null })
    expect(JSON.stringify(first.stored)).not.toContain(first.state)
    expect(JSON.stringify(first.stored)).not.toContain(verifier)
    expect(first.stored.expiresAt.getTime() - first.stored.createdAt.getTime()).toBeGreaterThan(590_000)
    expect(second.state).not.toBe(first.state)
    expect(second.cookie).not.toBe(first.cookie)
    expect(second.stored.requestId).not.toBe(first.stored.requestId)
    const request = inflateRawSync(Buffer.from(first.url.searchParams.get("SAMLRequest")!, "base64")).toString()
    expect(request).toContain(`ID="${first.stored.requestId}"`)
    expect(request).toContain(`AssertionConsumerServiceURL="${first.stored.acsUrl}"`)
    expect(request).toContain(`urn:flowmind:${identities.orgA.id}`)
  })

  it("accepts a cookie-less IdP POST but issues credentials only on the trusted cookie-bound completion", async () => {
    const handoff = await stage(await start())
    const stored = await storedAttempt(handoff.attempt)
    expect(handoff.response.headers["set-cookie"]).toBeUndefined()
    expect(handoff.response.headers["access-control-allow-origin"]).toBeUndefined()
    expect(handoff.response.headers["cache-control"]).toBe("no-store")
    expect(handoff.response.headers["referrer-policy"]).toBe("no-referrer")
    expect(handoff.location.origin).toBe(browser.origin)
    expect(handoff.location.pathname).toBe("/auth/saml/callback")
    expect(handoff.location.search).toBe("")
    expect(handoff.location.href).not.toContain(handoff.assertion)
    expect(stored.responseCiphertext).toMatch(/^saml:v1:/)
    expect(stored.handoffHash).toBe(hash(handoff.handoffToken))
    expect(JSON.stringify(stored)).not.toContain(handoff.assertion)
    expect(JSON.stringify(stored)).not.toContain(handoff.handoffToken)
    expect(stored.handoffExpiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(90_000)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
    const response = await complete(handoff)
    const result = rpcData(response, authSchema)
    expect(result.user.email).toBe(email)
    expect(JSON.stringify(response.headers["set-cookie"])).toContain("flowmind_refresh_v2=")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect((await me(result.token)).statusCode).toBe(200)
    expect(await storedAttempt(handoff.attempt)).toMatchObject({ responseCiphertext: null, usedAt: expect.any(Date) })
  })

  it("stages and consumes only once under genuine concurrent requests", async () => {
    const attempt = await start()
    const assertion = signedResponse(attempt)
    const staged = await Promise.all([postAssertion(attempt, assertion), postAssertion(attempt, assertion)])
    expect(staged.map((entry) => entry.statusCode).sort()).toEqual([303, 400])
    const response = staged.find((entry) => entry.statusCode === 303)!
    const location = new URL(String(response.headers.location))
    const handoffToken = new URLSearchParams(location.hash.slice(1)).get("handoffToken")!
    const handoff = { attempt, assertion, response, location, handoffToken }
    const consumed = await Promise.all([complete(handoff), complete(handoff)])
    expect(consumed.map((entry) => entry.statusCode).sort()).toEqual([200, 403])
    expect((await complete(handoff)).statusCode).toBe(403)
    expect((await postAssertion(attempt, assertion)).statusCode).toBe(400)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    expect(await prisma.authSession.count({ where: { user: { email } } })).toBe(1)
  })

  it("rejects absent, forged, duplicate or substituted cookies, states, handoffs and purposes before consumption", async () => {
    const first = await stage(await start())
    const second = await stage(await start())
    const forgedCookie = `flowmind_saml_${first.attempt.state}=${randomBytes(32).toString("base64url")}`
    const access = await aliceLogin()
    const rejected: NonNullable<Parameters<typeof complete>[1]>[] = [
      { cookie: "" }, { cookie: forgedCookie }, { cookie: `${first.attempt.cookie}; ${first.attempt.cookie}` },
      { cookie: second.attempt.cookie }, { state: second.attempt.state }, { handoffToken: second.handoffToken },
      { handoffToken: `${first.attempt.stored.id}.${randomBytes(32).toString("base64url")}` },
      { purpose: "link" as const, access }, { headers: { "x-flowmind-client": "native" } },
      { headers: { origin: "https://attacker.invalid" } },
    ]
    for (const changes of rejected) expect((await complete(first, changes)).statusCode).toBe(403)
    expect((await complete(first, { purpose: "link" })).statusCode).toBe(401)
    expect((await storedAttempt(first.attempt)).usedAt).toBeNull()
    expect((await storedAttempt(second.attempt)).usedAt).toBeNull()
    expect((await complete(first)).statusCode).toBe(200)
  })

  it("does not accept unstaged handoffs, GET callbacks or caller-supplied assertions and identities", async () => {
    const attempt = await start()
    const input = { state: attempt.state, handoffToken: `${attempt.stored.id}.${randomBytes(32).toString("base64url")}` }
    expect((await rpc(server, "auth.samlCallback", { method: "POST", input, headers: { ...browser, cookie: attempt.cookie } })).statusCode).toBe(403)
    const handoff = await stage(attempt)
    const bound = { state: attempt.state, handoffToken: handoff.handoffToken }
    expect((await rpc(server, "auth.samlCallback", { input: bound, headers: browser })).statusCode).toBe(405)
    for (const extra of [{ samlResponse: handoff.assertion }, { email: identities.alice.email }, { orgId: identities.orgB.id }]) {
      expect((await rpc(server, "auth.samlCallback", { method: "POST", input: { ...bound, ...extra }, headers: { ...browser, cookie: attempt.cookie } })).statusCode).toBe(400)
    }
    expect((await storedAttempt(attempt)).usedAt).toBeNull()
  })

  it.each(["request_before_post", "request_after_post", "handoff"] as const)("rejects expired %s proofs without creating a user", async (expiry) => {
    const attempt = await start()
    if (expiry === "request_before_post") {
      await prisma.samlAttempt.update({ where: { id: attempt.stored.id }, data: { expiresAt: new Date(0) } })
      expect((await postAssertion(attempt)).statusCode).toBe(400)
    } else {
      const handoff = await stage(attempt)
      await prisma.samlAttempt.update({ where: { id: attempt.stored.id }, data: expiry === "handoff" ? { handoffExpiresAt: new Date(0) } : { expiresAt: new Date(0) } })
      expect((await complete(handoff)).statusCode).toBe(403)
    }
    expect((await storedAttempt(attempt)).usedAt).toBeNull()
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it.each(["before_post", "after_post"] as const)("rejects changed organization configuration %s", async (when) => {
    const attempt = await start()
    const handoff = when === "after_post" ? await stage(attempt) : null
    await prisma.org.update({ where: { id: identities.orgA.id }, data: { samlConfig: { ...samlTestConfig, idpEntityId: "https://different-idp.invalid/entity" } } })
    expect((handoff ? await complete(handoff) : await postAssertion(attempt)).statusCode).toBe(handoff ? 403 : 400)
    expect((await storedAttempt(attempt)).usedAt).toBeNull()
  })

  it("binds completion to the exact configured API origin", async () => {
    const handoff = await stage(await start())
    vi.stubEnv("API_URL", "https://different-api.invalid")
    expect((await complete(handoff)).statusCode).toBe(403)
    expect((await storedAttempt(handoff.attempt)).usedAt).toBeNull()
  })

  it("consumes corrupted encrypted assertions without issuing credentials or allowing a retry", async () => {
    const handoff = await stage(await start())
    const stored = await storedAttempt(handoff.attempt)
    const bytes = Buffer.from(stored.responseCiphertext!.slice(8), "base64")
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
    await prisma.samlAttempt.update({ where: { id: stored.id }, data: { responseCiphertext: `saml:v1:${bytes.toString("base64")}` } })
    expect((await complete(handoff)).statusCode).toBe(403)
    expect(await storedAttempt(handoff.attempt)).toMatchObject({ usedAt: expect.any(Date), responseCiphertext: null })
    expect((await complete(handoff)).statusCode).toBe(403)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("authenticates ciphertext to its exact durable attempt and rejects database substitution", async () => {
    const first = await stage(await start())
    const second = await stage(await start())
    const source = await storedAttempt(first.attempt)
    await prisma.samlAttempt.update({ where: { id: second.attempt.stored.id }, data: { responseCiphertext: source.responseCiphertext } })
    expect((await complete(second)).statusCode).toBe(403)
    expect((await storedAttempt(first.attempt)).usedAt).toBeNull()
    expect((await complete(first)).statusCode).toBe(200)
  })

  it.each([
    ["unsigned assertion", { signAssertion: false }],
    ["unsigned response", { signResponse: false }],
    ["wrong subject request", { transformAssertion: (xml: string) => xml.replace(/InResponseTo="[^"]+"/, 'InResponseTo="_other-request"') }],
    ["wrong audience", { transformAssertion: (xml: string) => xml.replace(/<saml:Audience>[^<]+/, "<saml:Audience>urn:flowmind:other-org") }],
    ["wrong recipient", { transformAssertion: (xml: string) => xml.replace(/Recipient="[^"]+"/, 'Recipient="https://attacker.invalid/acs"') }],
    ["wrong destination", { transformResponse: (xml: string) => xml.replace(/Destination="[^"]+"/, 'Destination="https://attacker.invalid/acs"') }],
    ["expired assertion", { transformAssertion: (xml: string) => xml.replaceAll(/NotOnOrAfter="[^"]+"/g, 'NotOnOrAfter="2020-01-01T00:00:00Z"') }],
  ] satisfies [string, ResponseChanges][])("verifies cryptography and rejects %s after staging", async (_name, changes) => {
    const handoff = await stage(await start(), changes)
    const response = await complete(handoff)
    expect(response.statusCode).toBe(403)
    expect(response.body).not.toContain(handoff.assertion)
    expect(response.body).not.toContain(subject)
    expect(await storedAttempt(handoff.attempt)).toMatchObject({ usedAt: expect.any(Date), responseCiphertext: null })
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it("rejects a tampered signature and a signed response belonging to a different durable request", async () => {
    const first = await start()
    const second = await start()
    const assertion = signedResponse(first)
    const tampered = Buffer.from(Buffer.from(assertion, "base64").toString().replace(subject, "attacker-subject")).toString("base64")
    const posted = await postAssertion(first, tampered)
    expect(posted.statusCode).toBe(303)
    const handoffToken = new URLSearchParams(new URL(String(posted.headers.location)).hash.slice(1)).get("handoffToken")!
    expect((await complete({ attempt: first, assertion: tampered, handoffToken, location: new URL(String(posted.headers.location)), response: posted })).statusCode).toBe(403)
    const substituted = await postAssertion(second, assertion)
    expect(substituted.statusCode).toBe(303)
    const token = new URLSearchParams(new URL(String(substituted.headers.location)).hash.slice(1)).get("handoffToken")!
    expect((await complete({ attempt: second, assertion, handoffToken: token, location: new URL(String(substituted.headers.location)), response: substituted })).statusCode).toBe(403)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })
})

describe("exact SAML identity ownership and independent linking", () => {
  it.each(["alice", "bob"] as const)("never merges a verified email into the existing %s account", async (owner) => {
    const existing = identities[owner]
    const response = await complete(await stage(await start(), { email: existing.email.toUpperCase() }))
    expect(response.statusCode).toBe(409)
    expect(response.body).toContain("independent account linking")
    expect(await prisma.samlIdentity.count({ where: { orgId: identities.orgA.id } })).toBe(0)
    expect(await prisma.authSession.count({ where: { userId: existing.id } })).toBe(0)
    expect(await prisma.orgMember.count({ where: { userId: existing.id } })).toBe(1)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).email).toBe(existing.email)
  })

  it("maps an immutable subject, never replaces ownership with changed email claims and rejects changed qualifiers", async () => {
    const first = rpcData(await complete(await stage(await start())), authSchema)
    const returning = rpcData(await complete(await stage(await start(), { email: identities.bob.email })), authSchema)
    expect(returning.user).toEqual(first.user)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: first.user.id } })).email).toBe(email)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.bob.id } })).email).toBe(identities.bob.email)
    for (const changes of [
      { subject: "different-subject" },
      { transformAssertion: (xml: string) => xml.replace(/NameQualifier="[^"]+"/, 'NameQualifier="different-qualifier"') },
      { transformAssertion: (xml: string) => xml.replace("nameid-format:persistent", "nameid-format:unspecified") },
    ]) expect((await complete(await stage(await start(), changes))).statusCode).toBe(409)
    expect(await prisma.samlIdentity.count({ where: { userId: first.user.id } })).toBe(1)
    expect((await complete(await stage(await start({ orgId: identities.orgB.id })))).statusCode).toBe(409)
    expect(await prisma.orgMember.count({ where: { userId: first.user.id } })).toBe(1)
  })

  it("does not reprovision or restore a removed membership", async () => {
    const first = rpcData(await complete(await stage(await start())), authSchema)
    await prisma.orgMember.delete({ where: { orgId_userId: { orgId: identities.orgA.id, userId: first.user.id } } })
    expect((await complete(await stage(await start()))).statusCode).toBe(403)
    expect(await prisma.orgMember.count({ where: { userId: first.user.id } })).toBe(0)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    expect(await prisma.authSession.count({ where: { userId: first.user.id } })).toBe(1)
  })

  it("provisions one exact identity under distinct simultaneous sign-in attempts", async () => {
    const first = await stage(await start())
    const second = await stage(await start())
    const results = (await Promise.all([complete(first), complete(second)])).map((response) => rpcData(response, authSchema))
    expect(results[0]!.user).toEqual(results[1]!.user)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    expect(await prisma.samlIdentity.count({ where: { orgId: identities.orgA.id } })).toBe(1)
    expect(await prisma.orgMember.count({ where: { userId: results[0]!.user.id } })).toBe(1)
  })

  it("requires independent password proof, membership and browser transport before starting a link", async () => {
    const access = await aliceLogin()
    const input = { orgId: identities.orgA.id, currentPassword: identities.password }
    expect((await rpc(server, "auth.linkSaml", { method: "POST", input, headers: browser })).statusCode).toBe(401)
    expect((await rpc(server, "auth.linkSaml", { method: "POST", input, token: access })).statusCode).toBe(403)
    expect((await rpc(server, "auth.linkSaml", { method: "POST", input: { orgId: identities.orgA.id }, token: access, headers: browser })).statusCode).toBe(400)
    expect((await rpc(server, "auth.linkSaml", { method: "POST", input: { ...input, currentPassword: "wrong" }, token: access, headers: browser })).statusCode).toBe(403)
    expect((await rpc(server, "auth.linkSaml", { method: "POST", input: { ...input, orgId: identities.orgB.id }, token: access, headers: browser })).statusCode).toBe(403)
    expect(await prisma.samlAttempt.count({ where: { orgId: identities.orgA.id } })).toBe(0)
  })

  it("binds independent linking to the exact original family and replaces every old family atomically", async () => {
    const first = await aliceLogin()
    const second = await aliceLogin()
    const other = (await login(server, identities.bob.email, identities.password)).token
    const handoff = await stage(await start({ access: first }), { email: identities.bob.email })
    expect(handoff.attempt.stored).toMatchObject({ purpose: "link", authVersion: 0, sessionId: expect.any(String) })
    expect((await complete(handoff, { purpose: "link" })).statusCode).toBe(401)
    expect((await complete(handoff, { purpose: "link", access: second })).statusCode).toBe(403)
    expect((await complete(handoff, { purpose: "link", access: other })).statusCode).toBe(403)
    expect((await complete(handoff, { access: first })).statusCode).toBe(403)
    expect((await storedAttempt(handoff.attempt)).usedAt).toBeNull()
    const linked = rpcData(await complete(handoff, { purpose: "link", access: first }), authSchema)
    expect(linked.user).toEqual({ id: identities.alice.id, email: identities.alice.email })
    expect((await me(first)).statusCode).toBe(401)
    expect((await me(second)).statusCode).toBe(401)
    expect((await me(linked.token)).statusCode).toBe(200)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).authVersion).toBe(1)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id, revokedAt: null } })).toBe(1)
    expect((await prisma.samlIdentity.findFirstOrThrow({ where: { orgId: identities.orgA.id } })).userId).toBe(identities.alice.id)
    const returning = rpcData(await complete(await stage(await start(), { email: identities.bob.email })), authSchema)
    expect(returning.user).toEqual(linked.user)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.bob.id } })).email).toBe(identities.bob.email)
  })

  it.each(["revoked", "expired", "version", "membership"] as const)("rechecks %s before committing the linked identity", async (change) => {
    const access = await aliceLogin()
    const handoff = await stage(await start({ access }))
    if (change === "version") await prisma.user.update({ where: { id: identities.alice.id }, data: { authVersion: { increment: 1 } } })
    else if (change === "membership") await prisma.orgMember.delete({ where: { orgId_userId: { orgId: identities.orgA.id, userId: identities.alice.id } } })
    else await prisma.authSession.update({ where: { id: handoff.attempt.stored.sessionId! }, data: change === "revoked" ? { revokedAt: new Date() } : { expiresAt: new Date(0) } })
    expect((await complete(handoff, { purpose: "link", access })).statusCode).toBe(change === "membership" ? 403 : 401)
    expect(await prisma.samlIdentity.count({ where: { orgId: identities.orgA.id } })).toBe(0)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(1)
  })

  it("never steals an identity already owned by a different account", async () => {
    const owner = rpcData(await complete(await stage(await start())), authSchema)
    const access = await aliceLogin()
    expect((await complete(await stage(await start({ access })), { purpose: "link", access })).statusCode).toBe(409)
    expect((await prisma.samlIdentity.findFirstOrThrow({ where: { orgId: identities.orgA.id } })).userId).toBe(owner.user.id)
    expect((await me(access)).statusCode).toBe(200)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).authVersion).toBe(0)
  })

  it("allows only one simultaneous security change from the same original family", async () => {
    const access = await aliceLogin()
    const first = await stage(await start({ access }))
    const second = await stage(await start({ access }), { subject: "second-linked-subject" })
    const responses = await Promise.all([complete(first, { purpose: "link", access }), complete(second, { purpose: "link", access })])
    expect(responses.filter((entry) => entry.statusCode === 200)).toHaveLength(1)
    expect([401, 403]).toContain(responses.find((entry) => entry.statusCode !== 200)!.statusCode)
    expect(await prisma.samlIdentity.count({ where: { userId: identities.alice.id } })).toBe(1)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id, revokedAt: null } })).toBe(1)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })).authVersion).toBe(1)
  })

  it("preserves local MFA on SAML login and requires an unused local factor for independent linking", async () => {
    const access = await aliceLogin()
    const linked = rpcData(await complete(await stage(await start({ access }), { email: identities.alice.email }), { purpose: "link", access }), authSchema)
    const setup = rpcData(await rpc(server, "auth.setupMfa", { method: "POST", token: linked.token, headers: browser,
      input: { currentPassword: identities.password } }), z.object({ secret: z.string() }))
    const enabled = rpcData(await rpc(server, "auth.confirmMfa", { method: "POST", token: linked.token, headers: browser,
      input: { currentPassword: identities.password, token: totp(setup.secret, Date.now() - 30_000) } }), authSchema.extend({ recoveryCodes: z.array(z.string()).length(10) }))
    const sessions = await prisma.authSession.count({ where: { userId: identities.alice.id } })
    const response = await complete(await stage(await start(), { email: identities.alice.email }))
    const challenge = rpcData(response, challengeSchema)
    expect(JSON.stringify(response.headers["set-cookie"])).not.toContain("flowmind_refresh_v2")
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(sessions)
    expect((await me(challenge.challengeToken)).statusCode).toBe(401)
    const authenticated = rpcData(await rpc(server, "auth.completeMfa", { method: "POST", headers: browser,
      input: { challengeToken: challenge.challengeToken, code: enabled.recoveryCodes[0] } }), authSchema)
    expect(authenticated.user.id).toBe(identities.alice.id)
    const input = { orgId: identities.orgA.id, currentPassword: identities.password }
    expect((await rpc(server, "auth.linkSaml", { method: "POST", token: authenticated.token, headers: browser, input })).statusCode).toBe(403)
    await start({ access: authenticated.token, factor: enabled.recoveryCodes[1] })
    expect((await rpc(server, "auth.linkSaml", { method: "POST", token: authenticated.token, headers: browser,
      input: { ...input, token: enabled.recoveryCodes[1] } })).statusCode).toBe(403)
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: identities.alice.id, usedAt: { not: null } } })).toBe(2)
  })
})

describe("SAML ACS boundary and owner configuration privacy", () => {
  it.each([
    ["duplicate response", (form: URLSearchParams) => form.append("SAMLResponse", "c2VjcmV0")],
    ["duplicate state", (form: URLSearchParams) => form.append("RelayState", "a".repeat(43))],
    ["unknown field", (form: URLSearchParams) => form.append("secret", "private-fixture")],
    ["missing response", (form: URLSearchParams) => form.delete("SAMLResponse")],
    ["missing state", (form: URLSearchParams) => form.delete("RelayState")],
    ["empty response", (form: URLSearchParams) => form.set("SAMLResponse", "")],
    ["invalid state", (form: URLSearchParams) => form.set("RelayState", "invalid")],
    ["invalid encoding", (form: URLSearchParams) => form.set("SAMLResponse", "not-base64!")],
    ["oversized response", (form: URLSearchParams) => form.set("SAMLResponse", "a".repeat(174_765))],
  ])("rejects %s forms without staging or reflecting their secrets", async (_name, mutate) => {
    const attempt = await start()
    const form = new URLSearchParams({ SAMLResponse: signedResponse(attempt), RelayState: attempt.state })
    mutate(form)
    const response = await server.inject({ method: "POST", url: SAML_ACS_PATH,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: idpOrigin }, payload: form.toString() })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.body).not.toContain("private-fixture")
    expect(response.body).not.toContain(subject)
    expect((await storedAttempt(attempt)).handoffHash).toBeNull()
  })

  it("enforces the form body cap before parsing and does not grant a broader cross-origin exception", async () => {
    const attempt = await start()
    const response = await server.inject({ method: "POST", url: SAML_ACS_PATH,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: idpOrigin }, payload: "a".repeat(SAML_FORM_LIMIT + 1) })
    expect(response.statusCode).toBe(413)
    for (const request of [
      { method: "POST" as const, url: `${SAML_ACS_PATH}?extra=true`, contentType: "application/x-www-form-urlencoded" },
      { method: "POST" as const, url: SAML_ACS_PATH, contentType: "application/json" },
      { method: "GET" as const, url: SAML_ACS_PATH, contentType: "application/x-www-form-urlencoded" },
      { method: "POST" as const, url: "/trpc/auth.login", contentType: "application/x-www-form-urlencoded" },
    ]) expect((await server.inject({ method: request.method, url: request.url, headers: { origin: idpOrigin, "content-type": request.contentType } })).statusCode).toBe(403)
    expect((await postAssertion(attempt, signedResponse(attempt), "https://attacker.invalid")).statusCode).toBe(400)
    expect((await storedAttempt(attempt)).handoffHash).toBeNull()
  })

  it.each(["null", null])("accepts the narrow signed-IdP POST transport with Origin %s", async (origin) => {
    const attempt = await start()
    const response = await postAssertion(attempt, signedResponse(attempt), origin)
    expect(response.statusCode).toBe(303)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
    expect((await rpc(server, "auth.samlLogin", { method: "POST", headers: { ...browser, origin: "null" }, input: { orgId: identities.orgA.id } })).statusCode).toBe(403)
  })

  it("exposes only SP metadata publicly and only configuration presence to ordinary members", async () => {
    const response = await server.inject({ method: "GET", url: `/auth/saml/metadata/${identities.orgA.id}` })
    expect(response.statusCode).toBe(200)
    expect(response.headers["content-type"]).toContain("application/samlmetadata+xml")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).toContain(`urn:flowmind:${identities.orgA.id}`)
    expect(response.body).toContain('WantAssertionsSigned="true"')
    expect(response.body).not.toContain(samlTestConfig.idpEntityId)
    expect(response.body).not.toContain("X509Certificate")
    const info = await rpc(server, "auth.samlMetadata", { input: { orgId: identities.orgA.id } })
    const publicMetadata = rpcData(info, z.object({ entityId: z.string(), acsUrl: z.string().url(), metadataUrl: z.string().url() }).strict())
    expect(publicMetadata.acsUrl).toContain(SAML_ACS_PATH)
    const access = (await login(server, identities.admin.email, identities.password)).token
    const organizations = await rpc(server, "auth.samlOrganizations", { token: access })
    expect(rpcData(organizations, z.array(z.object({ id: z.string(), name: z.string(), role: z.string(), configured: z.boolean(), linked: z.boolean() }).strict()))).toEqual([
      { id: identities.orgA.id, name: identities.orgA.name, role: "ADMIN", configured: true, linked: false },
    ])
    expect(organizations.headers["cache-control"]).toBe("no-store")
    expect(organizations.body).not.toContain(samlTestConfig.idpEntityId)
    expect((await rpc(server, "auth.samlSettings", { token: access, input: { orgId: identities.orgA.id } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.samlSettings", { token: await aliceLogin(), input: { orgId: identities.orgB.id } })).statusCode).toBe(403)
  })

  it("allows only the current organization owner to update valid, strict configuration", async () => {
    const owner = await aliceLogin()
    const admin = (await login(server, identities.admin.email, identities.password)).token
    const input = { orgId: identities.orgA.id, ...samlTestConfig }
    expect((await rpc(server, "auth.setupSaml", { method: "POST", token: admin, input })).statusCode).toBe(403)
    expect((await rpc(server, "auth.setupSaml", { method: "POST", token: owner, input: { ...input, orgId: identities.orgB.id } })).statusCode).toBe(403)
    expect((await rpc(server, "auth.setupSaml", { method: "POST", token: owner, input: { ...input, email: identities.alice.email } })).statusCode).toBe(400)
    for (const invalid of [{ idpSsoUrl: "http://idp.invalid/sso" }, { idpSsoUrl: "https://user:pass@idp.invalid/sso" }, { idpCertificate: "not-a-certificate" }]) {
      expect((await rpc(server, "auth.setupSaml", { method: "POST", token: owner, input: { ...input, ...invalid } })).statusCode).toBe(412)
    }
    expect(rpcData(await rpc(server, "auth.setupSaml", { method: "POST", token: owner, input }), z.object({ success: z.literal(true) }))).toEqual({ success: true })
    const settings = await rpc(server, "auth.samlSettings", { token: owner, input: { orgId: identities.orgA.id } })
    expect(settings.headers["cache-control"]).toBe("no-store")
    expect(rpcData(settings, z.object({ config: z.object({ idpEntityId: z.string() }) })).config.idpEntityId).toBe(samlTestConfig.idpEntityId)
    expect((await server.inject({ method: "GET", url: "/auth/saml/metadata/missing-org" })).statusCode).toBe(404)
    await prisma.org.update({ where: { id: identities.orgA.id }, data: { samlConfig: {} } })
    expect((await server.inject({ method: "GET", url: `/auth/saml/metadata/${identities.orgA.id}` })).statusCode).toBe(412)
  })
})
