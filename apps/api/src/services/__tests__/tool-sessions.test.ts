import { beforeEach, describe, expect, it } from "vitest"
import type { Ruleset } from "@flowmind/permission"
import {
  ToolSessionClosedError,
  ToolSessionNotFoundError,
  ToolSessionService,
  ToolSessionVersionConflictError,
  type ToolPermissionState,
  type ToolSessionEventRecord,
  type ToolSessionRecord,
  type ToolSessionRepository,
} from "../tool-sessions"

class MemoryToolSessionRepository implements ToolSessionRepository {
  private nextId = 0
  readonly sessions = new Map<string, ToolSessionRecord>()
  readonly policies = new Map<string, ToolPermissionState>()
  readonly events = new Map<string, ToolSessionEventRecord[]>()

  async createSession(input: { ownerId: string; expiresAt: Date }): Promise<ToolSessionRecord> {
    const now = new Date()
    const session: ToolSessionRecord = {
      id: `tool-session-${++this.nextId}`,
      ownerId: input.ownerId,
      status: "ACTIVE",
      expiresAt: input.expiresAt,
      closedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    this.sessions.set(session.id, session)
    return session
  }

  async findSession(ownerId: string, sessionId: string): Promise<ToolSessionRecord | null> {
    const session = this.sessions.get(sessionId)
    return session?.ownerId === ownerId ? session : null
  }

  async markSessionExpired(ownerId: string, sessionId: string, now: Date): Promise<boolean> {
    const session = await this.findSession(ownerId, sessionId)
    if (!session || session.status !== "ACTIVE" || session.expiresAt > now) return false
    session.status = "EXPIRED"
    session.updatedAt = now
    return true
  }

  async closeSession(ownerId: string, sessionId: string, now: Date): Promise<boolean> {
    const session = await this.findSession(ownerId, sessionId)
    if (!session || session.status !== "ACTIVE" || session.expiresAt <= now) return false
    session.status = "CLOSED"
    session.closedAt = now
    session.updatedAt = now
    return true
  }

  async findPermissionState(ownerId: string): Promise<ToolPermissionState | null> {
    return this.policies.get(ownerId) ?? null
  }

  async createPermissionState(ownerId: string, rules: Ruleset): Promise<ToolPermissionState> {
    if (this.policies.has(ownerId)) throw new Error("unique constraint")
    const now = new Date()
    const state: ToolPermissionState = { ownerId, version: 1, rules, createdAt: now, updatedAt: now }
    this.policies.set(ownerId, state)
    return state
  }

  async updatePermissionState(ownerId: string, expectedVersion: number, rules: Ruleset, now: Date): Promise<boolean> {
    const state = this.policies.get(ownerId)
    if (!state || state.version !== expectedVersion) return false
    state.version += 1
    state.rules = rules
    state.updatedAt = now
    return true
  }

  async appendEvent(ownerId: string, sessionId: string, event: { type: "message_added" | "session_summarized"; data: Record<string, unknown> }): Promise<ToolSessionEventRecord> {
    if (!(await this.findSession(ownerId, sessionId))) throw new ToolSessionNotFoundError()
    const record: ToolSessionEventRecord = {
      id: (this.events.get(sessionId)?.at(-1)?.id ?? 0) + 1,
      sessionId,
      type: event.type,
      data: event.data,
      createdAt: new Date(),
    }
    this.events.set(sessionId, [...(this.events.get(sessionId) ?? []), record])
    return record
  }

  async listEvents(ownerId: string, sessionId: string): Promise<ToolSessionEventRecord[]> {
    if (!(await this.findSession(ownerId, sessionId))) throw new ToolSessionNotFoundError()
    return [...(this.events.get(sessionId) ?? [])]
  }

  async replaceEvents(ownerId: string, sessionId: string, events: Array<{ type: "message_added" | "session_summarized"; data: Record<string, unknown> }>): Promise<void> {
    if (!(await this.findSession(ownerId, sessionId))) throw new ToolSessionNotFoundError()
    this.events.delete(sessionId)
    for (const event of events) await this.appendEvent(ownerId, sessionId, event)
  }
}

describe("ToolSessionService", () => {
  let now: Date
  let repository: MemoryToolSessionRepository
  let service: ToolSessionService

  beforeEach(() => {
    now = new Date("2026-10-07T12:00:00.000Z")
    repository = new MemoryToolSessionRepository()
    service = new ToolSessionService(repository, () => now)
  })

  it("creates server-owned sessions and rejects foreign owners", async () => {
    const session = await service.create("owner-a")

    expect(session.id).toMatch(/^tool-session-/)
    expect(session.ownerId).toBe("owner-a")
    expect(session.status).toBe("ACTIVE")
    await expect(service.requireActive("owner-b", session.id)).rejects.toBeInstanceOf(ToolSessionNotFoundError)
  })

  it("expires sessions at the durable deadline and preserves closed lifecycle state", async () => {
    const session = await service.create("owner-a", 60_000)
    now = new Date(session.expiresAt)
    await expect(service.requireActive("owner-a", session.id)).rejects.toThrow("expired")
    expect((await service.get("owner-a", session.id)).status).toBe("EXPIRED")

    const closed = await service.create("owner-a")
    await service.close("owner-a", closed.id)
    await expect(service.requireActive("owner-a", closed.id)).rejects.toBeInstanceOf(ToolSessionClosedError)
    expect((await service.close("owner-a", closed.id)).status).toBe("CLOSED")
  })

  it("uses optimistic policy versions and allows one concurrent writer", async () => {
    const initial = await service.getPermissionState("owner-a")
    expect(initial).toMatchObject({ ownerId: "owner-a", version: 1, rules: [] })

    const [first, second] = await Promise.allSettled([
      service.updatePermissionState("owner-a", 1, [{ permission: "read", pattern: "**", action: "allow" }]),
      service.updatePermissionState("owner-a", 1, [{ permission: "read", pattern: "secret/**", action: "deny" }]),
    ])
    expect([first.status, second.status].filter((status) => status === "fulfilled")).toHaveLength(1)
    const rejected = [first, second].find((result) => result.status === "rejected")
    expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(ToolSessionVersionConflictError)
    expect((await service.getPermissionState("owner-a")).version).toBe(2)
  })

  it("parses persisted permission JSON before returning trusted state", async () => {
    repository.policies.set("owner-a", {
      ownerId: "owner-a",
      version: 1,
      rules: [{ permission: "read", pattern: "**", action: "invalid" as "allow" }],
      createdAt: now,
      updatedAt: now,
    })

    await expect(service.getPermissionState("owner-a")).rejects.toThrow("invalid action")
  })

  it("rejects persisted permission state with an invalid version", async () => {
    repository.policies.set("owner-a", {
      ownerId: "owner-a",
      version: 0,
      rules: [],
      createdAt: now,
      updatedAt: now,
    })

    await expect(service.getPermissionState("owner-a")).rejects.toThrow("version is invalid")
  })
})
