import { createHash } from "node:crypto"
import type { PrismaClient } from "@flowmind/db"
import { TenantWorkspace, WorkspaceError } from "@flowmind/workspace"

export const TOOL_MUTATION_LEASE_TTL_MS = 60_000
export const MAX_TOOL_JOURNAL_BYTES = 1 * 1024 * 1024

export type ToolMutationLeaseStatus = "ACTIVE" | "RELEASED" | "EXPIRED"
export type ToolMutationJournalStatus = "OPEN" | "COMMITTED" | "ROLLED_BACK" | "FAILED"

export interface ToolMutationLeaseRecord {
  id: string
  ownerId: string
  sessionId: string
  scope: string
  status: ToolMutationLeaseStatus
  expiresAt: Date
  releasedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface ToolMutationJournalRecord {
  id: string
  ownerId: string
  sessionId: string
  leaseId: string
  path: string
  status: ToolMutationJournalStatus
  existed: boolean
  beforeBytes: Uint8Array | null
  beforeHash: string | null
  afterHash: string | null
  error: string | null
  createdAt: Date
  updatedAt: Date
  lease: ToolMutationLeaseRecord
}

export interface ToolMutationRepository {
  acquireLease(input: {
    ownerId: string
    sessionId: string
    scope: string
    expiresAt: Date
    now: Date
  }): Promise<ToolMutationLeaseRecord | null>
  releaseLease(ownerId: string, leaseId: string, now: Date): Promise<boolean>
  claimExpiredLease(ownerId: string, leaseId: string, now: Date, renewedUntil: Date): Promise<boolean>
  createJournal(input: {
    ownerId: string
    sessionId: string
    leaseId: string
    path: string
    existed: boolean
    beforeBytes: Uint8Array | null
    beforeHash: string | null
  }): Promise<ToolMutationJournalRecord>
  listOpenJournals(ownerId: string): Promise<ToolMutationJournalRecord[]>
  finishJournal(input: {
    ownerId: string
    journalId: string
    leaseId: string
    status: Exclude<ToolMutationJournalStatus, "OPEN">
    afterHash?: string | null
    error?: string | null
    now: Date
  }): Promise<boolean>
}

export class MutationLeaseUnavailableError extends Error {
  constructor(scope: string) {
    super(`Workspace mutation is already active for ${scope}`)
    this.name = "MutationLeaseUnavailableError"
  }
}

export class MutationJournalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MutationJournalError"
  }
}

export interface BegunFileMutation {
  journal: ToolMutationJournalRecord
  path: ReturnType<TenantWorkspace["relativePath"]>
}

export class ToolMutationService {
  constructor(
    private readonly repository: ToolMutationRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async beginFileMutation(ownerId: string, sessionId: string, workspace: TenantWorkspace, inputPath: unknown): Promise<BegunFileMutation> {
    const path = workspace.relativePath(inputPath)
    const now = this.now()
    const lease = await this.repository.acquireLease({
      ownerId,
      sessionId,
      scope: path,
      expiresAt: new Date(now.getTime() + TOOL_MUTATION_LEASE_TTL_MS),
      now,
    })
    if (!lease) throw new MutationLeaseUnavailableError(path)

    try {
      const beforeBytes = await readExistingFile(workspace, path)
      const journal = await this.repository.createJournal({
        ownerId,
        sessionId,
        leaseId: lease.id,
        path,
        existed: beforeBytes !== null,
        beforeBytes,
        beforeHash: beforeBytes ? hashBytes(beforeBytes) : null,
      })
      return { journal, path }
    } catch (error) {
      await this.repository.releaseLease(ownerId, lease.id, this.now()).catch(() => undefined)
      throw error
    }
  }

  async commitFileMutation(ownerId: string, mutation: BegunFileMutation, workspace: TenantWorkspace): Promise<void> {
    const afterBytes = await readExistingFile(workspace, mutation.path)
    const committed = await this.repository.finishJournal({
      ownerId,
      journalId: mutation.journal.id,
      leaseId: mutation.journal.leaseId,
      status: "COMMITTED",
      afterHash: afterBytes ? hashBytes(afterBytes) : null,
      now: this.now(),
    })
    if (!committed) throw new MutationJournalError("Workspace mutation journal could not be committed")
  }

  async rollbackFileMutation(ownerId: string, mutation: BegunFileMutation, workspace: TenantWorkspace, reason?: unknown): Promise<void> {
    try {
      if (mutation.journal.beforeBytes) {
        await workspace.writeFile(mutation.path, mutation.journal.beforeBytes)
      } else {
        await deleteIfPresent(workspace, mutation.path)
      }
      const rolledBack = await this.repository.finishJournal({
        ownerId,
        journalId: mutation.journal.id,
        leaseId: mutation.journal.leaseId,
        status: "ROLLED_BACK",
        error: formatError(reason),
        now: this.now(),
      })
      if (!rolledBack) throw new MutationJournalError("Workspace mutation journal could not be rolled back")
    } catch (error) {
      await this.repository.finishJournal({
        ownerId,
        journalId: mutation.journal.id,
        leaseId: mutation.journal.leaseId,
        status: "FAILED",
        error: formatError(error),
        now: this.now(),
      }).catch(() => undefined)
      throw error
    }
  }

  async recoverExpiredJournals(ownerId: string, workspace: TenantWorkspace): Promise<number> {
    const journals = await this.repository.listOpenJournals(ownerId)
    let recovered = 0
    for (const journal of journals) {
      const now = this.now()
      if (journal.lease.expiresAt > now) continue
      const claimed = await this.repository.claimExpiredLease(
        ownerId,
        journal.leaseId,
        now,
        new Date(now.getTime() + TOOL_MUTATION_LEASE_TTL_MS),
      )
      if (!claimed) continue
      const path = workspace.relativePath(journal.path)
      try {
        if (journal.beforeBytes) {
          await workspace.writeFile(path, journal.beforeBytes)
        } else {
          await deleteIfPresent(workspace, path)
        }
        await this.repository.finishJournal({
          ownerId,
          journalId: journal.id,
          leaseId: journal.leaseId,
          status: "ROLLED_BACK",
          error: "Recovered after expired mutation lease",
          now: this.now(),
        })
        recovered += 1
      } catch (error) {
        await this.repository.finishJournal({
          ownerId,
          journalId: journal.id,
          leaseId: journal.leaseId,
          status: "FAILED",
          error: formatError(error),
          now: this.now(),
        }).catch(() => undefined)
      }
    }
    return recovered
  }
}

export function createPrismaToolMutationRepository(client: PrismaClient): ToolMutationRepository {
  return {
    async acquireLease(input) {
      try {
        return await client.$transaction(async (tx) => {
          await tx.toolMutationLease.upsert({
            where: { ownerId_scope: { ownerId: input.ownerId, scope: input.scope } },
            create: {
              ownerId: input.ownerId,
              sessionId: input.sessionId,
              scope: input.scope,
              status: "RELEASED",
              expiresAt: input.now,
            },
            update: {},
          })
          const claimed = await tx.toolMutationLease.updateMany({
            where: {
              ownerId: input.ownerId,
              scope: input.scope,
              OR: [{ status: { not: "ACTIVE" } }, { expiresAt: { lte: input.now } }],
            },
            data: { sessionId: input.sessionId, status: "ACTIVE", expiresAt: input.expiresAt, releasedAt: null },
          })
          if (claimed.count !== 1) return null
          const lease = await tx.toolMutationLease.findUnique({ where: { ownerId_scope: { ownerId: input.ownerId, scope: input.scope } } })
          return lease ? parseLease(lease) : null
        })
      } catch (error) {
        if (isPrismaErrorCode(error, "P2002")) return null
        throw error
      }
    },
    async releaseLease(ownerId, leaseId, now) {
      const result = await client.toolMutationLease.updateMany({
        where: { id: leaseId, ownerId, status: "ACTIVE" },
        data: { status: "RELEASED", releasedAt: now },
      })
      return result.count === 1
    },
    async claimExpiredLease(ownerId, leaseId, now, renewedUntil) {
      const result = await client.toolMutationLease.updateMany({
        where: { id: leaseId, ownerId, status: "ACTIVE", expiresAt: { lte: now } },
        data: { status: "ACTIVE", expiresAt: renewedUntil, releasedAt: null },
      })
      return result.count === 1
    },
    async createJournal(input) {
      const journal = await client.toolMutationJournal.create({
        data: {
          ownerId: input.ownerId,
          sessionId: input.sessionId,
          leaseId: input.leaseId,
          path: input.path,
          existed: input.existed,
          beforeBytes: input.beforeBytes ? Buffer.from(input.beforeBytes) : null,
          beforeHash: input.beforeHash,
        },
        include: { lease: true },
      })
      return parseJournal(journal)
    },
    async listOpenJournals(ownerId) {
      const journals = await client.toolMutationJournal.findMany({
        where: { ownerId, status: "OPEN" },
        include: { lease: true },
        orderBy: { createdAt: "asc" },
      })
      return journals.map(parseJournal)
    },
    async finishJournal(input) {
      return client.$transaction(async (tx) => {
        const journal = await tx.toolMutationJournal.updateMany({
          where: { id: input.journalId, ownerId: input.ownerId, leaseId: input.leaseId, status: "OPEN" },
          data: { status: input.status, afterHash: input.afterHash ?? null, error: input.error ?? null },
        })
        if (journal.count !== 1) return false
        await tx.toolMutationLease.updateMany({
          where: { id: input.leaseId, ownerId: input.ownerId, status: "ACTIVE" },
          data: { status: "RELEASED", releasedAt: input.now },
        })
        return true
      })
    },
  }
}

async function readExistingFile(workspace: TenantWorkspace, path: ReturnType<TenantWorkspace["relativePath"]>): Promise<Uint8Array | null> {
  try {
    const bytes = await workspace.readFile(path)
    if (bytes.byteLength > MAX_TOOL_JOURNAL_BYTES) throw new MutationJournalError("Workspace mutation journal exceeds its byte limit")
    return bytes
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "NOT_FOUND") return null
    throw error
  }
}

async function deleteIfPresent(workspace: TenantWorkspace, path: ReturnType<TenantWorkspace["relativePath"]>): Promise<void> {
  try {
    await workspace.deleteFile(path)
  } catch (error) {
    if (!(error instanceof WorkspaceError) || error.code !== "NOT_FOUND") throw error
  }
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 1_000)
}

function isPrismaErrorCode(error: unknown, code: string): error is { code: string } {
  return typeof error === "object" && error !== null && "code" in error && error.code === code
}

function parseLease(value: {
  id: string
  ownerId: string
  sessionId: string
  scope: string
  status: string
  expiresAt: Date
  releasedAt: Date | null
  createdAt: Date
  updatedAt: Date
}): ToolMutationLeaseRecord {
  if (value.status !== "ACTIVE" && value.status !== "RELEASED" && value.status !== "EXPIRED") {
    throw new MutationJournalError("Mutation lease status is invalid")
  }
  return { ...value, status: value.status }
}

function parseJournal(value: {
  id: string
  ownerId: string
  sessionId: string
  leaseId: string
  path: string
  status: string
  existed: boolean
  beforeBytes: Uint8Array | null
  beforeHash: string | null
  afterHash: string | null
  error: string | null
  createdAt: Date
  updatedAt: Date
  lease: {
    id: string
    ownerId: string
    sessionId: string
    scope: string
    status: string
    expiresAt: Date
    releasedAt: Date | null
    createdAt: Date
    updatedAt: Date
  }
}): ToolMutationJournalRecord {
  if (value.status !== "OPEN" && value.status !== "COMMITTED" && value.status !== "ROLLED_BACK" && value.status !== "FAILED") {
    throw new MutationJournalError("Mutation journal status is invalid")
  }
  if (value.beforeBytes && value.beforeBytes.byteLength > MAX_TOOL_JOURNAL_BYTES) {
    throw new MutationJournalError("Mutation journal bytes exceed their limit")
  }
  return { ...value, status: value.status, lease: parseLease(value.lease) }
}
