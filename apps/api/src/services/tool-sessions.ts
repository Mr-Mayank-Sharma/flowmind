import type { Prisma, PrismaClient } from "@flowmind/db"
import { parseRuleset, type Ruleset } from "@flowmind/permission"

export const DEFAULT_TOOL_SESSION_TTL_MS = 30 * 60 * 1000
export const MIN_TOOL_SESSION_TTL_MS = 60 * 1000
export const MAX_TOOL_SESSION_TTL_MS = 24 * 60 * 60 * 1000

export type ToolSessionStatus = "ACTIVE" | "CLOSED" | "EXPIRED"
export type ToolSessionEventType = "message_added" | "session_summarized"

export interface ToolSessionEventRecord {
  id: number
  sessionId: string
  type: ToolSessionEventType
  data: Record<string, unknown>
  createdAt: Date
}

export interface ToolSessionMessage {
  id: string
  role: "user" | "assistant" | "system"
  content: string
  toolCalls?: Array<{ name: string; args: Record<string, unknown>; result?: string }>
  timestamp: number
  tokenCount?: number
}

export interface ToolSessionRecord {
  id: string
  ownerId: string
  status: ToolSessionStatus
  expiresAt: Date
  closedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface ToolPermissionState {
  ownerId: string
  version: number
  rules: Ruleset
  createdAt: Date
  updatedAt: Date
}

export interface ToolSessionRepository {
  createSession(input: { ownerId: string; expiresAt: Date }): Promise<ToolSessionRecord>
  findSession(ownerId: string, sessionId: string): Promise<ToolSessionRecord | null>
  markSessionExpired(ownerId: string, sessionId: string, now: Date): Promise<boolean>
  closeSession(ownerId: string, sessionId: string, now: Date): Promise<boolean>
  findPermissionState(ownerId: string): Promise<ToolPermissionState | null>
  createPermissionState(ownerId: string, rules: Ruleset): Promise<ToolPermissionState>
  updatePermissionState(ownerId: string, expectedVersion: number, rules: Ruleset, now: Date): Promise<boolean>
  appendEvent(ownerId: string, sessionId: string, event: { type: ToolSessionEventType; data: Record<string, unknown> }): Promise<ToolSessionEventRecord>
  listEvents(ownerId: string, sessionId: string): Promise<ToolSessionEventRecord[]>
  replaceEvents(ownerId: string, sessionId: string, events: Array<{ type: ToolSessionEventType; data: Record<string, unknown> }>): Promise<void>
}

export class ToolSessionNotFoundError extends Error {
  constructor() {
    super("Tool session not found")
    this.name = "ToolSessionNotFoundError"
  }
}

export class ToolSessionExpiredError extends Error {
  constructor() {
    super("Tool session has expired")
    this.name = "ToolSessionExpiredError"
  }
}

export class ToolSessionClosedError extends Error {
  constructor() {
    super("Tool session is closed")
    this.name = "ToolSessionClosedError"
  }
}

export class ToolSessionVersionConflictError extends Error {
  constructor(public readonly expectedVersion: number, public readonly actualVersion: number) {
    super(`Permission policy version ${expectedVersion} is stale; current version is ${actualVersion}`)
    this.name = "ToolSessionVersionConflictError"
  }
}

export class InvalidToolSessionTtlError extends Error {
  constructor() {
    super(`Tool session TTL must be between ${MIN_TOOL_SESSION_TTL_MS}ms and ${MAX_TOOL_SESSION_TTL_MS}ms`)
    this.name = "InvalidToolSessionTtlError"
  }
}

export class ToolSessionService {
  constructor(
    private readonly repository: ToolSessionRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(ownerId: string, ttlMs = DEFAULT_TOOL_SESSION_TTL_MS): Promise<ToolSessionRecord> {
    if (!ownerId) throw new Error("Tool session owner is required")
    if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TOOL_SESSION_TTL_MS || ttlMs > MAX_TOOL_SESSION_TTL_MS) {
      throw new InvalidToolSessionTtlError()
    }
    const createdAt = this.now()
    return this.repository.createSession({ ownerId, expiresAt: new Date(createdAt.getTime() + ttlMs) })
  }

  async get(ownerId: string, sessionId: string): Promise<ToolSessionRecord> {
    const session = await this.findOwned(ownerId, sessionId)
    if (session.status !== "ACTIVE") return session
    if (session.expiresAt > this.now()) return session

    await this.repository.markSessionExpired(ownerId, sessionId, this.now())
    return { ...session, status: "EXPIRED" }
  }

  async requireActive(ownerId: string, sessionId: string): Promise<ToolSessionRecord> {
    const session = await this.get(ownerId, sessionId)
    if (session.status === "EXPIRED") throw new ToolSessionExpiredError()
    if (session.status === "CLOSED") throw new ToolSessionClosedError()
    return session
  }

  async close(ownerId: string, sessionId: string): Promise<ToolSessionRecord> {
    const session = await this.get(ownerId, sessionId)
    if (session.status === "EXPIRED") throw new ToolSessionExpiredError()
    if (session.status === "CLOSED") return session

    const closedAt = this.now()
    const closed = await this.repository.closeSession(ownerId, sessionId, closedAt)
    if (!closed) {
      const current = await this.get(ownerId, sessionId)
      if (current.status === "EXPIRED") throw new ToolSessionExpiredError()
      if (current.status === "CLOSED") return current
      throw new Error("Tool session could not be closed")
    }
    return { ...session, status: "CLOSED", closedAt, updatedAt: closedAt }
  }

  async getPermissionState(ownerId: string): Promise<ToolPermissionState> {
    if (!ownerId) throw new Error("Permission policy owner is required")
    const current = await this.repository.findPermissionState(ownerId)
    if (current) return parsePermissionState(current)

    try {
      return parsePermissionState(await this.repository.createPermissionState(ownerId, []))
    } catch (error) {
      const raced = await this.repository.findPermissionState(ownerId)
      if (raced) return parsePermissionState(raced)
      throw error
    }
  }

  async updatePermissionState(ownerId: string, expectedVersion: number, rules: Ruleset): Promise<ToolPermissionState> {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new ToolSessionVersionConflictError(expectedVersion, 0)
    }
    const parsedRules = parseRuleset(rules)
    const current = await this.getPermissionState(ownerId)
    if (current.version !== expectedVersion) {
      throw new ToolSessionVersionConflictError(expectedVersion, current.version)
    }

    const updatedAt = this.now()
    const updated = await this.repository.updatePermissionState(ownerId, expectedVersion, parsedRules, updatedAt)
    if (!updated) {
      const latest = await this.getPermissionState(ownerId)
      throw new ToolSessionVersionConflictError(expectedVersion, latest.version)
    }

    return {
      ...current,
      version: expectedVersion + 1,
      rules: parsedRules,
      updatedAt,
    }
  }

  async appendEvent(ownerId: string, sessionId: string, event: { type: ToolSessionEventType; data: Record<string, unknown> }): Promise<ToolSessionEventRecord> {
    await this.requireActive(ownerId, sessionId)
    return this.repository.appendEvent(ownerId, sessionId, event)
  }

  async getEvents(ownerId: string, sessionId: string): Promise<ToolSessionEventRecord[]> {
    await this.requireActive(ownerId, sessionId)
    return this.repository.listEvents(ownerId, sessionId)
  }

  async appendMessage(ownerId: string, sessionId: string, message: Omit<ToolSessionMessage, "id" | "timestamp">): Promise<ToolSessionEventRecord> {
    if (!message.content || message.content.length > 100_000) throw new Error("Tool session message content is invalid")
    if (message.toolCalls && JSON.stringify(message.toolCalls).length > 16_384) throw new Error("Tool session tool metadata is too large")
    return this.appendEvent(ownerId, sessionId, { type: "message_added", data: message })
  }

  async getMessages(ownerId: string, sessionId: string): Promise<ToolSessionMessage[]> {
    const events = await this.getEvents(ownerId, sessionId)
    return events.flatMap((event) => {
      if (event.type !== "message_added") return []
      return [parseSessionMessage(event)]
    })
  }

  async estimateTokens(ownerId: string, sessionId: string): Promise<number> {
    const messages = await this.getMessages(ownerId, sessionId)
    return estimateMessageTokens(messages)
  }

  async compact(ownerId: string, sessionId: string): Promise<{ summary: string; pruned: number }> {
    const messages = await this.getMessages(ownerId, sessionId)
    if (estimateMessageTokens(messages) <= 128_000) return { summary: "", pruned: 0 }

    let recentCount = 0
    let recentTokens = 0
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!message) continue
      recentTokens += messageTokenCount(message)
      recentCount += 1
      if (recentTokens >= 16_000) break
    }
    const pruned = messages.length - recentCount
    if (pruned <= 0) return { summary: "", pruned: 0 }

    const removed = messages.slice(0, pruned)
    const summary = summarizeMessages(removed)
    const retained = messages.slice(pruned)
    await this.repository.replaceEvents(ownerId, sessionId, [
      { type: "session_summarized", data: { summary, pruned } },
      ...retained.map(({ id: _id, timestamp: _timestamp, ...message }) => ({ type: "message_added" as const, data: message })),
    ])
    return { summary, pruned }
  }

  async clearEvents(ownerId: string, sessionId: string): Promise<void> {
    await this.requireActive(ownerId, sessionId)
    await this.repository.replaceEvents(ownerId, sessionId, [])
  }

  private async findOwned(ownerId: string, sessionId: string): Promise<ToolSessionRecord> {
    if (!ownerId || !sessionId) throw new ToolSessionNotFoundError()
    const session = await this.repository.findSession(ownerId, sessionId)
    if (!session) throw new ToolSessionNotFoundError()
    return session
  }
}

export function createPrismaToolSessionRepository(client: PrismaClient): ToolSessionRepository {
  return {
    async createSession(input) {
      return client.toolSession.create({ data: input })
    },
    async findSession(ownerId, sessionId) {
      return client.toolSession.findFirst({ where: { id: sessionId, ownerId } })
    },
    async markSessionExpired(ownerId, sessionId, now) {
      const result = await client.toolSession.updateMany({
        where: { id: sessionId, ownerId, status: "ACTIVE", expiresAt: { lte: now } },
        data: { status: "EXPIRED" },
      })
      return result.count === 1
    },
    async closeSession(ownerId, sessionId, now) {
      const result = await client.toolSession.updateMany({
        where: { id: sessionId, ownerId, status: "ACTIVE", expiresAt: { gt: now } },
        data: { status: "CLOSED", closedAt: now },
      })
      return result.count === 1
    },
    async findPermissionState(ownerId) {
      const state = await client.toolPermissionPolicy.findUnique({ where: { ownerId } })
      if (!state) return null
      return parsePermissionState(state)
    },
    async createPermissionState(ownerId, rules) {
      const state = await client.toolPermissionPolicy.create({ data: { ownerId, rules: rulesAsJson(rules) } })
      return parsePermissionState(state)
    },
    async updatePermissionState(ownerId, expectedVersion, rules, now) {
      const result = await client.toolPermissionPolicy.updateMany({
        where: { ownerId, version: expectedVersion },
        data: { version: { increment: 1 }, rules: rulesAsJson(rules), updatedAt: now },
      })
      return result.count === 1
    },
    async appendEvent(ownerId, sessionId, event) {
      const session = await client.toolSession.findFirst({ where: { id: sessionId, ownerId } })
      if (!session) throw new ToolSessionNotFoundError()
      const created = await client.toolSessionEvent.create({
        data: { sessionId, type: event.type, data: event.data as Prisma.InputJsonValue },
      })
      return parseSessionEvent(created)
    },
    async listEvents(ownerId, sessionId) {
      const session = await client.toolSession.findFirst({ where: { id: sessionId, ownerId } })
      if (!session) throw new ToolSessionNotFoundError()
      const events = await client.toolSessionEvent.findMany({ where: { sessionId }, orderBy: { id: "asc" } })
      return events.map(parseSessionEvent)
    },
    async replaceEvents(ownerId, sessionId, events) {
      await client.$transaction(async (tx) => {
        const session = await tx.toolSession.findFirst({ where: { id: sessionId, ownerId } })
        if (!session) throw new ToolSessionNotFoundError()
        await tx.toolSessionEvent.deleteMany({ where: { sessionId } })
        if (events.length > 0) {
          await tx.toolSessionEvent.createMany({
            data: events.map((event) => ({ sessionId, type: event.type, data: event.data as Prisma.InputJsonValue })),
          })
        }
      })
    },
  }
}

function rulesAsJson(rules: Ruleset): Prisma.InputJsonValue {
  return rules.map((rule) => ({
    permission: rule.permission,
    pattern: rule.pattern,
    action: rule.action,
  })) as Prisma.InputJsonValue
}

function parsePermissionState(value: {
  ownerId: string
  version: number
  rules: unknown
  createdAt: Date
  updatedAt: Date
}): ToolPermissionState {
  if (!value.ownerId) throw new Error("Permission policy owner is missing")
  if (!Number.isSafeInteger(value.version) || value.version < 1) {
    throw new Error("Permission policy version is invalid")
  }
  return {
    ownerId: value.ownerId,
    version: value.version,
    rules: parseRuleset(value.rules),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

function parseSessionEvent(value: {
  id: number
  sessionId: string
  type: string
  data: unknown
  createdAt: Date
}): ToolSessionEventRecord {
  if (value.type !== "message_added" && value.type !== "session_summarized") {
    throw new Error("Tool session event type is invalid")
  }
  if (!value.data || typeof value.data !== "object" || Array.isArray(value.data)) {
    throw new Error("Tool session event data is invalid")
  }
  return { id: value.id, sessionId: value.sessionId, type: value.type, data: value.data as Record<string, unknown>, createdAt: value.createdAt }
}

function parseSessionMessage(event: ToolSessionEventRecord): ToolSessionMessage {
  const role = event.data.role
  const content = event.data.content
  if (role !== "user" && role !== "assistant" && role !== "system") throw new Error("Tool session message role is invalid")
  if (typeof content !== "string" || content.length > 100_000) throw new Error("Tool session message content is invalid")
  const toolCalls = event.data.toolCalls
  return {
    id: String(event.id),
    role,
    content,
    ...(Array.isArray(toolCalls) ? { toolCalls: toolCalls as ToolSessionMessage["toolCalls"] } : {}),
    timestamp: event.createdAt.getTime(),
  }
}

function messageTokenCount(message: ToolSessionMessage): number {
  return Math.ceil((message.content.length + (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0)) / 4)
}

function estimateMessageTokens(messages: ToolSessionMessage[]): number {
  return messages.reduce((total, message) => total + messageTokenCount(message), 0)
}

function summarizeMessages(messages: ToolSessionMessage[]): string {
  const userMessages = messages.filter((message) => message.role === "user").length
  const assistantMessages = messages.filter((message) => message.role === "assistant").length
  const toolCalls = messages.reduce((total, message) => total + (message.toolCalls?.length ?? 0), 0)
  return `Conversation with ${userMessages} user messages, ${assistantMessages} assistant responses, ${toolCalls} tool calls.`
}
