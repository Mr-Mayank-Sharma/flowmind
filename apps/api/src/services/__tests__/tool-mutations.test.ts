import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TenantWorkspace } from "@flowmind/workspace"
import {
  MutationLeaseUnavailableError,
  ToolMutationService,
  type ToolMutationJournalRecord,
  type ToolMutationLeaseRecord,
  type ToolMutationRepository,
} from "../tool-mutations"

class MemoryMutationRepository implements ToolMutationRepository {
  private leaseNumber = 0
  private journalNumber = 0
  readonly leases = new Map<string, ToolMutationLeaseRecord>()
  readonly journals = new Map<string, ToolMutationJournalRecord>()
  beforeClaim: (() => Promise<void>) | undefined

  async acquireLease(input: { ownerId: string; sessionId: string; scope: string; expiresAt: Date; now: Date }): Promise<ToolMutationLeaseRecord | null> {
    const key = `${input.ownerId}:${input.scope}`
    const existing = this.leases.get(key)
    if (existing?.status === "ACTIVE" && existing.expiresAt > input.now) return null
    const now = new Date(input.now)
    const lease: ToolMutationLeaseRecord = {
      id: existing?.id ?? `lease-${++this.leaseNumber}`,
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      scope: input.scope,
      status: "ACTIVE",
      expiresAt: input.expiresAt,
      releasedAt: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    this.leases.set(key, lease)
    return lease
  }

  async releaseLease(ownerId: string, leaseId: string, now: Date): Promise<boolean> {
    const lease = [...this.leases.values()].find((candidate) => candidate.id === leaseId && candidate.ownerId === ownerId && candidate.status === "ACTIVE")
    if (!lease) return false
    lease.status = "RELEASED"
    lease.releasedAt = now
    lease.updatedAt = now
    return true
  }

  async claimExpiredLease(ownerId: string, leaseId: string, now: Date, renewedUntil: Date): Promise<boolean> {
    const beforeClaim = this.beforeClaim
    this.beforeClaim = undefined
    await beforeClaim?.()
    const lease = [...this.leases.values()].find((candidate) => candidate.id === leaseId && candidate.ownerId === ownerId)
    if (!lease || lease.status !== "ACTIVE" || lease.expiresAt > now) return false
    lease.expiresAt = renewedUntil
    lease.releasedAt = null
    lease.updatedAt = now
    return true
  }

  async createJournal(input: { ownerId: string; sessionId: string; leaseId: string; path: string; existed: boolean; beforeBytes: Uint8Array | null; beforeHash: string | null }): Promise<ToolMutationJournalRecord> {
    const lease = [...this.leases.values()].find((candidate) => candidate.id === input.leaseId)
    if (!lease) throw new Error("lease not found")
    const now = new Date()
    const journal: ToolMutationJournalRecord = {
      id: `journal-${++this.journalNumber}`,
      ...input,
      status: "OPEN",
      afterHash: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      lease,
    }
    this.journals.set(journal.id, journal)
    return journal
  }

  async listOpenJournals(ownerId: string): Promise<ToolMutationJournalRecord[]> {
    return [...this.journals.values()].filter((journal) => journal.ownerId === ownerId && journal.status === "OPEN")
  }

  async finishJournal(input: { ownerId: string; journalId: string; leaseId: string; status: "COMMITTED" | "ROLLED_BACK" | "FAILED"; afterHash?: string | null; error?: string | null; now: Date }): Promise<boolean> {
    const journal = this.journals.get(input.journalId)
    if (!journal || journal.ownerId !== input.ownerId || journal.leaseId !== input.leaseId || journal.status !== "OPEN") return false
    journal.status = input.status
    journal.afterHash = input.afterHash ?? null
    journal.error = input.error ?? null
    journal.updatedAt = input.now
    await this.releaseLease(input.ownerId, input.leaseId, input.now)
    return true
  }
}

describe("ToolMutationService", () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  async function createWorkspace(): Promise<TenantWorkspace> {
    const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-mutations-"))
    roots.push(root)
    return TenantWorkspace.open({ ownerId: "owner-a", rootPath: root })
  }

  it("serializes same-path mutations and commits the journal", async () => {
    const workspace = await createWorkspace()
    const repository = new MemoryMutationRepository()
    const service = new ToolMutationService(repository)
    const file = workspace.relativePath("notes.txt")
    await workspace.writeFile(file, "before")

    const mutation = await service.beginFileMutation("owner-a", "session-a", workspace, file)
    await expect(service.beginFileMutation("owner-a", "session-b", workspace, file)).rejects.toBeInstanceOf(MutationLeaseUnavailableError)
    await workspace.writeFile(file, "after")
    await service.commitFileMutation("owner-a", mutation, workspace)

    expect(await workspace.readText(file)).toBe("after")
    expect(repository.journals.get(mutation.journal.id)?.status).toBe("COMMITTED")
    expect(repository.leases.get("owner-a:notes.txt")?.status).toBe("RELEASED")
    await workspace.close()
  })

  it("rolls back existing content and newly created files", async () => {
    const workspace = await createWorkspace()
    const repository = new MemoryMutationRepository()
    const service = new ToolMutationService(repository)
    const existing = workspace.relativePath("existing.txt")
    await workspace.writeFile(existing, "before")
    const existingMutation = await service.beginFileMutation("owner-a", "session-a", workspace, existing)
    await workspace.writeFile(existing, "after")
    await service.rollbackFileMutation("owner-a", existingMutation, workspace, new Error("worker failed"))
    expect(await workspace.readText(existing)).toBe("before")

    const created = workspace.relativePath("created.txt")
    const createdMutation = await service.beginFileMutation("owner-a", "session-a", workspace, created)
    await workspace.writeFile(created, "new")
    await service.rollbackFileMutation("owner-a", createdMutation, workspace, new Error("worker failed"))
    await expect(workspace.readFile(created)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await workspace.close()
  })

  it("recovers an open journal after its lease expires", async () => {
    const workspace = await createWorkspace()
    const repository = new MemoryMutationRepository()
    let now = new Date("2026-10-08T12:00:00.000Z")
    const service = new ToolMutationService(repository, () => now)
    const file = workspace.relativePath("recover.txt")
    await workspace.writeFile(file, "before")
    await service.beginFileMutation("owner-a", "session-a", workspace, file)
    await workspace.writeFile(file, "partial")
    now = new Date(now.getTime() + 61_000)

    expect(await service.recoverExpiredJournals("owner-a", workspace)).toBe(1)
    expect(await workspace.readText(file)).toBe("before")
    expect([...repository.journals.values()][0]?.status).toBe("ROLLED_BACK")
    await workspace.close()
  })

  it("does not restore stale bytes after a new mutation claims the expired lease", async () => {
    const workspace = await createWorkspace()
    const repository = new MemoryMutationRepository()
    let now = new Date("2026-10-08T12:00:00.000Z")
    const service = new ToolMutationService(repository, () => now)
    const file = workspace.relativePath("recover-race.txt")
    await workspace.writeFile(file, "before")
    await service.beginFileMutation("owner-a", "session-a", workspace, file)
    await workspace.writeFile(file, "partial")
    now = new Date(now.getTime() + 61_000)
    repository.beforeClaim = async () => {
      const replacement = await repository.acquireLease({
        ownerId: "owner-a",
        sessionId: "session-b",
        scope: "recover-race.txt",
        expiresAt: new Date(now.getTime() + 60_000),
        now,
      })
      expect(replacement).not.toBeNull()
    }

    expect(await service.recoverExpiredJournals("owner-a", workspace)).toBe(0)
    expect(await workspace.readText(file)).toBe("partial")
    await workspace.close()
  })
})
