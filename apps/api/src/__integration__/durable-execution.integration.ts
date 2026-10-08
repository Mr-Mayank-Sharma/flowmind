import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { prisma } from "@flowmind/db"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { TenantWorkspace } from "@flowmind/workspace"
import {
  MutationLeaseUnavailableError,
  ToolMutationService,
  createPrismaToolMutationRepository,
} from "../services/tool-mutations"
import { createPrismaToolSessionRepository, ToolSessionService } from "../services/tool-sessions"
import { createIdentityFixture } from "./fixtures"

describe("durable execution persistence", () => {
  let identity: Awaited<ReturnType<typeof createIdentityFixture>>
  let workspace: TenantWorkspace
  let workspaceRoot: string

  beforeAll(async () => {
    identity = await createIdentityFixture()
    workspaceRoot = await mkdtemp(`${tmpdir()}/flowmind-durable-execution-`)
    workspace = await TenantWorkspace.open({ ownerId: identity.alice.id, rootPath: workspaceRoot })
  })

  afterAll(async () => {
    await workspace?.close()
    await identity?.dispose()
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true })
  })

  it("allows only one database-backed mutation lease across service instances", async () => {
    const sessions = [
      new ToolSessionService(createPrismaToolSessionRepository(prisma)),
      new ToolSessionService(createPrismaToolSessionRepository(prisma)),
    ]
    const mutations = [
      new ToolMutationService(createPrismaToolMutationRepository(prisma)),
      new ToolMutationService(createPrismaToolMutationRepository(prisma)),
    ]
    const sessionRecords = await Promise.all(sessions.map((service) => service.create(identity.alice.id)))

    const attempts = await Promise.allSettled(
      mutations.map((service, index) => service.beginFileMutation(
        identity.alice.id,
        sessionRecords[index]!.id,
        workspace,
        "shared/output.txt",
      )),
    )
    const fulfilled = attempts.filter((attempt) => attempt.status === "fulfilled")
    const rejected = attempts.filter((attempt) => attempt.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(MutationLeaseUnavailableError)

    const winnerIndex = attempts.findIndex((attempt) => attempt.status === "fulfilled")
    const winner = (attempts[winnerIndex] as PromiseFulfilledResult<Awaited<ReturnType<ToolMutationService["beginFileMutation"]>>>).value
    await workspace.writeFile(winner.path, "winner")
    await mutations[winnerIndex]!.commitFileMutation(identity.alice.id, winner, workspace)

    expect(await workspace.readText(workspace.relativePath("shared/output.txt"))).toBe("winner")
    expect(await prisma.toolMutationLease.count({ where: { ownerId: identity.alice.id, status: "ACTIVE" } })).toBe(0)
    expect(await prisma.toolMutationJournal.count({ where: { ownerId: identity.alice.id, status: "COMMITTED" } })).toBe(1)

    await Promise.all(sessionRecords.map((session) => sessions[0]!.close(identity.alice.id, session.id)))
  })

  it("reads session history written by an independent service instance", async () => {
    const writer = new ToolSessionService(createPrismaToolSessionRepository(prisma))
    const reader = new ToolSessionService(createPrismaToolSessionRepository(prisma))
    const session = await writer.create(identity.alice.id)

    await writer.appendMessage(identity.alice.id, session.id, { role: "user", content: "Inspect the workspace" })
    await writer.appendMessage(identity.alice.id, session.id, {
      role: "assistant",
      content: "I found one file.",
      toolCalls: [{ name: "read", args: { filePath: "notes.txt" }, result: "one file" }],
    })

    const messages = await reader.getMessages(identity.alice.id, session.id)
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ role: "user", content: "Inspect the workspace" })
    expect(messages[1]).toMatchObject({ role: "assistant", content: "I found one file." })
    expect(messages[1]?.toolCalls).toEqual([{ name: "read", args: { filePath: "notes.txt" }, result: "one file" }])
    expect(await reader.estimateTokens(identity.alice.id, session.id)).toBeGreaterThan(0)

    await writer.close(identity.alice.id, session.id)
  })
})
