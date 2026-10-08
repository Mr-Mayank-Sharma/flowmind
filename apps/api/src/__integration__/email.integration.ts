import { createHash } from "node:crypto"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { prisma } from "@flowmind/db"
import { AuthService } from "@flowmind/auth"
import { z } from "zod"
import * as mailer from "../lib/mailer"
import { closeRedis } from "../lib/redis"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"

const registrationSchema = z.object({ user: z.object({ id: z.string(), email: z.string() }), token: z.string() })
let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let registrationEmail: string

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => {
  identities = await createIdentityFixture()
  registrationEmail = `case-${identities.fixtureId}@example.invalid`
})
afterEach(async () => {
  vi.restoreAllMocks()
  await prisma.user.deleteMany({ where: { email: { contains: `case-${identities.fixtureId}`, mode: "insensitive" } } })
  await identities.dispose()
})
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

describe("canonical account email", () => {
  it("normalizes registration and resolves the same account through API and package login", async () => {
    const response = await rpc(server, "auth.register", { method: "POST", input: { email: ` \t${registrationEmail.toUpperCase()}\n`, password: identities.password } })
    const { user } = rpcData(response, registrationSchema)
    expect(user.email).toBe(registrationEmail)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(registrationEmail)
    expect((await login(server, ` ${registrationEmail.toUpperCase()} `, identities.password)).token).toBeTruthy()
    const result = await AuthService.login({ email: `\t${registrationEmail.toUpperCase()}\n`, password: identities.password })
    if ("mfaRequired" in result) throw new Error("Fixture has no MFA")
    expect(result.user.id).toBe(user.id)
    expect(result.user).not.toHaveProperty("passwordHash")
  })

  it("serializes concurrent registration across the API and shared package without duplicate accounts or 500s", async () => {
    const attemptApi = async (email: string) => (await rpc(server, "auth.register", { method: "POST", input: { email, password: identities.password } })).statusCode
    const attemptPackage = AuthService.register({ email: ` ${registrationEmail.toUpperCase()} `, password: identities.password })
      .then(() => 200, (error: unknown) => {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/already registered/)
        return 409
      })
    const statuses = await Promise.all([attemptApi(registrationEmail), attemptApi(registrationEmail.toUpperCase()), attemptPackage])
    expect(statuses.sort()).toEqual([200, 409, 409])
    const users = await prisma.user.findMany({ where: { email: registrationEmail }, include: { authSessions: true } })
    expect(users).toHaveLength(1)
    expect(users[0]?.authSessions).toHaveLength(1)
  })

  it("enforces canonical storage and uniqueness even for direct database writes and updates", async () => {
    await expect(prisma.user.create({ data: { email: registrationEmail.toUpperCase() } })).rejects.toThrow()
    await expect(prisma.user.create({ data: { email: ` ${registrationEmail} ` } })).rejects.toThrow()
    await prisma.user.create({ data: { email: registrationEmail } })
    await expect(prisma.user.create({ data: { email: registrationEmail } })).rejects.toMatchObject({ code: "P2002" })
    await expect(prisma.user.update({ where: { email: registrationEmail }, data: { email: registrationEmail.toUpperCase() } })).rejects.toThrow()
    expect(await prisma.user.count({ where: { email: registrationEmail } })).toBe(1)
  })

  it("resolves concurrent case and whitespace variants to the same login principal", async () => {
    const responses = await Promise.all([identities.alice.email, identities.alice.email.toUpperCase(), ` \t${identities.alice.email}\r\n`].map((email) =>
      rpc(server, "auth.login", { method: "POST", input: { email, password: identities.password } })))
    for (const response of responses) expect(rpcData(response, registrationSchema).user.id).toBe(identities.alice.id)
    expect(await prisma.authSession.count({ where: { userId: identities.alice.id } })).toBe(3)
    expect(await prisma.authSession.count({ where: { userId: identities.bob.id } })).toBe(0)
  })

  it("shares the failed-login budget across case and whitespace variants", async () => {
    for (let index = 0; index < 5; index++) {
      const email = index % 2 ? ` ${identities.alice.email.toUpperCase()} ` : identities.alice.email
      expect((await rpc(server, "auth.login", { method: "POST", input: { email, password: "Incorrect-passphrase" } })).statusCode).toBe(401)
    }
    expect((await rpc(server, "auth.login", { method: "POST", input: { email: `\t${identities.alice.email}\n`, password: identities.password } })).statusCode).toBe(429)
  })

  it("addresses concurrent reset requests to one canonical account and consumes only the latest token", async () => {
    const sendMail = vi.spyOn(mailer, "sendMail").mockResolvedValue(true)
    const tokens = await login(server, identities.alice.email, identities.password)
    const responses = await Promise.all([identities.alice.email.toUpperCase(), ` ${identities.alice.email} `].map((email) =>
      rpc(server, "auth.requestPasswordReset", { method: "POST", input: { email } })))
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200])
    expect(sendMail).toHaveBeenCalledTimes(2)
    const resetTokens = sendMail.mock.calls.map(([mail]) => {
      expect(mail.to).toBe(identities.alice.email)
      const token = /token=([a-f0-9]{64})/.exec(mail.text)?.[1]
      expect(token).toBeTruthy()
      return token!
    })
    const account = await prisma.user.findUniqueOrThrow({ where: { id: identities.alice.id } })
    const currentToken = resetTokens.find((token) => createHash("sha256").update(token).digest("hex") === account.passwordResetToken)!
    expect(currentToken).toBeTruthy()
    const staleToken = resetTokens.find((token) => token !== currentToken)!
    const reset = (token: string) => rpc(server, "auth.resetPassword", { method: "POST", input: { token, newPassword: "Changed-normalized-email-passphrase" } })
    expect((await reset(staleToken)).statusCode).toBe(400)
    expect((await reset(currentToken)).statusCode).toBe(200)
    expect((await reset(currentToken)).statusCode).toBe(400)
    expect((await rpc(server, "auth.me", { token: tokens.token })).statusCode).toBe(401)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identities.bob.id } })).passwordResetToken).toBeNull()
    expect((await login(server, ` ${identities.alice.email.toUpperCase()} `, "Changed-normalized-email-passphrase")).token).toBeTruthy()
  })

  it("keeps the reset response identical for absent and passwordless accounts", async () => {
    const sendMail = vi.spyOn(mailer, "sendMail").mockResolvedValue(true)
    await prisma.user.update({ where: { id: identities.alice.id }, data: { passwordHash: null } })
    const responses = await Promise.all([registrationEmail, ` ${identities.alice.email.toUpperCase()} `].map((email) =>
      rpc(server, "auth.requestPasswordReset", { method: "POST", input: { email } })))
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200])
    expect(responses[0]?.json()).toEqual(responses[1]?.json())
    expect(sendMail).not.toHaveBeenCalled()
  })

  it("normalizes workspace invitations without changing membership authorization", async () => {
    const tokens = await login(server, identities.alice.email, identities.password)
    const response = await rpc(server, "console.inviteMember", { method: "POST", token: tokens.token, input: { orgId: identities.orgA.id, email: ` ${identities.bob.email.toUpperCase()} `, role: "MEMBER" } })
    expect(response.statusCode).toBe(200)
    expect(await prisma.orgMember.findUnique({ where: { orgId_userId: { orgId: identities.orgA.id, userId: identities.bob.id } } })).toMatchObject({ role: "MEMBER" })
  })
})
