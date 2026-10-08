import { evaluate, type Ruleset } from "@flowmind/permission"
import { toolRegistry, type ToolContext, type ToolDef } from "@flowmind/tool-system"
import { TenantWorkspace } from "@flowmind/workspace"
import { createHash } from "node:crypto"
import { withOwnerWorkspace } from "./tenant-workspace"
import { ToolMutationService } from "./tool-mutations"
import {
  type ToolPermissionState,
  type ToolSessionRecord,
  ToolSessionService,
} from "./tool-sessions"

export const DESTRUCTIVE_TOOL_IDS = new Set([
  "bash",
  "write",
  "edit",
  "apply_patch",
  "applypatch",
  "update_todos",
])

export const WORKSPACE_TOOL_IDS = new Set(["read", "write", "edit", "glob", "todowrite"])

const SERVER_TOOL_CEILING = new Set([
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "bash",
  "webfetch",
  "websearch",
  "http_request",
  "apply_patch",
  "applypatch",
  "todowrite",
  "update_todos",
])

const SAFE_DEFAULT_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "http_request",
  "todowrite",
])

const MUTATING_TOOL_IDS = new Set(["write", "edit", "todowrite"])

export interface ToolExecutionRequest {
  ownerId: string
  toolId: string
  args: Record<string, unknown>
  sessionId?: string
  approved?: boolean
  workspace?: TenantWorkspace
  messageId?: string
  agent?: string
}

export interface ToolExecutionResult {
  result: Awaited<ReturnType<ToolDef["execute"]>>
  session: ToolSessionRecord
}

export interface ExternalToolExecutionRequest {
  ownerId: string
  toolId: string
  args: unknown
  sessionId?: string
  approved?: boolean
  dispatch: (session: ToolSessionRecord) => Promise<unknown>
}

export interface ExternalToolExecutionResult {
  result: unknown
  session: ToolSessionRecord
}

export class ToolExecutionNotFoundError extends Error {
  constructor(toolId: string) {
    super(`Tool ${toolId} not found`)
    this.name = "ToolExecutionNotFoundError"
  }
}

export class ToolExecutionDeniedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ToolExecutionDeniedError"
  }
}

export class ToolExecutionService {
  constructor(
    private readonly sessions: ToolSessionService,
    private readonly registry: { get(toolId: string): ToolDef | undefined } = toolRegistry,
    private readonly openWorkspace: typeof withOwnerWorkspace = withOwnerWorkspace,
    private readonly mutations?: ToolMutationService,
  ) {}

  createSession(ownerId: string): Promise<ToolSessionRecord> {
    return this.sessions.create(ownerId)
  }

  async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
    const tool = this.requireTool(request.toolId)
    const session = request.sessionId
      ? await this.sessions.requireActive(request.ownerId, request.sessionId)
      : await this.sessions.create(request.ownerId)
    const permissionState = await this.sessions.getPermissionState(request.ownerId)
    this.authorizeTool(tool.id, request.approved === true, permissionState)

    const execute = (workspace?: TenantWorkspace) => tool.execute(request.args, {
      ownerId: request.ownerId,
      ...(workspace ? { workspace } : {}),
      sessionId: session.id,
      messageId: request.messageId ?? `msg_${Date.now()}`,
      agent: request.agent ?? "user",
      ask: async (input) => this.authorizeRequest(tool.id, input.permission, input.patterns, request.approved === true, permissionState),
      metadata() {},
    } satisfies ToolContext)

    if (request.workspace && request.workspace.ownerId !== request.ownerId) {
      throw new ToolExecutionDeniedError("Tool workspace does not belong to the execution owner")
    }
    const executeWorkspaceMutation = async (workspace: TenantWorkspace) => {
      const mutations = this.mutations
      if (!mutations || !MUTATING_TOOL_IDS.has(tool.id)) return execute(workspace)
      await mutations.recoverExpiredJournals(request.ownerId, workspace)
      const path = mutationPath(tool.id, request.args, session.id)
      if (!path) return execute(workspace)
      const mutation = await mutations.beginFileMutation(request.ownerId, session.id, workspace, path)
      try {
        const result = await execute(workspace)
        await mutations.commitFileMutation(request.ownerId, mutation, workspace)
        return result
      } catch (error) {
        await mutations.rollbackFileMutation(request.ownerId, mutation, workspace, error)
        throw error
      }
    }

    const result = WORKSPACE_TOOL_IDS.has(tool.id)
      ? request.workspace
        ? await executeWorkspaceMutation(request.workspace)
        : await this.openWorkspace(request.ownerId, executeWorkspaceMutation)
      : await execute()
    if (typeof result.output === "string") {
      await this.sessions.appendMessage(request.ownerId, session.id, {
        role: "assistant",
        content: result.output,
        toolCalls: [{ name: tool.id, args: request.args, result: result.output }],
      })
    }
    return { result, session }
  }

  async executeExternal(request: ExternalToolExecutionRequest): Promise<ExternalToolExecutionResult> {
    const session = request.sessionId
      ? await this.sessions.requireActive(request.ownerId, request.sessionId)
      : await this.sessions.create(request.ownerId)
    const permissionState = await this.sessions.getPermissionState(request.ownerId)
    this.authorizeExternalTool(request.toolId, request.args, request.approved === true, permissionState)

    const result = await request.dispatch(session)
    const serializedResult = typeof result === "string" ? result : JSON.stringify(result)
    if (serializedResult) {
      const boundedResult = serializedResult.slice(0, 100_000)
      await this.sessions.appendMessage(request.ownerId, session.id, {
        role: "assistant",
        content: boundedResult,
        toolCalls: [{ name: request.toolId, args: recordArgs(request.args), result: boundedResult }],
      })
    }
    return { result, session }
  }

  private requireTool(toolId: string): ToolDef {
    if (!toolId) throw new ToolExecutionNotFoundError(toolId)
    if (!SERVER_TOOL_CEILING.has(toolId)) {
      throw new ToolExecutionDeniedError(`Tool ${toolId} is outside the server execution ceiling`)
    }
    const tool = this.registry.get(toolId)
    if (!tool || tool.id !== toolId) throw new ToolExecutionNotFoundError(toolId)
    return tool
  }

  private authorizeTool(toolId: string, approved: boolean, permissionState: ToolPermissionState): void {
    if (DESTRUCTIVE_TOOL_IDS.has(toolId) && !approved) {
      throw new ToolExecutionDeniedError(`Tool ${toolId} requires a server-side approval before executing.`)
    }
    if (permissionState.rules.length === 0) return

    const permission = this.permissionForTool(toolId)
    const rule = evaluate(permission, "*", permissionState.rules)
    if (rule.action === "deny") {
      throw new ToolExecutionDeniedError(`Permission denied for ${permission}:*`)
    }
    if (rule.action === "ask" && !approved) {
      throw new ToolExecutionDeniedError(`Permission approval required for ${permission}:*`)
    }
  }

  private authorizeRequest(
    toolId: string,
    permission: string,
    patterns: string[],
    approved: boolean,
    permissionState: ToolPermissionState,
  ): void {
    for (const pattern of patterns) {
      const rule = this.findRule(toolId, permission, pattern, permissionState.rules)
      if (rule?.action === "deny") {
        throw new ToolExecutionDeniedError(`Permission denied for ${permission}:${pattern}`)
      }
      if (rule?.action === "ask" && !approved) {
        throw new ToolExecutionDeniedError(`Permission approval required for ${permission}:${pattern}`)
      }
    }
  }

  private authorizeExternalTool(
    toolId: string,
    args: unknown,
    approved: boolean,
    permissionState: ToolPermissionState,
  ): void {
    if (permissionState.rules.length === 0) return

    const permission = externalPermissionForTool(toolId)
    const pattern = externalPatternForTool(toolId, args)
    const broadRule = evaluate(permission, "*", permissionState.rules)
    if (broadRule.action === "deny") {
      throw new ToolExecutionDeniedError(`Permission denied for ${permission}:${pattern}`)
    }
    if (broadRule.action === "ask" && !approved) {
      throw new ToolExecutionDeniedError(`Permission approval required for ${permission}:${pattern}`)
    }
    const rule = evaluate(permission, pattern, permissionState.rules)
    if (rule.action === "deny") {
      throw new ToolExecutionDeniedError(`Permission denied for ${permission}:${pattern}`)
    }
    if (rule.action === "ask" && !approved) {
      throw new ToolExecutionDeniedError(`Permission approval required for ${permission}:${pattern}`)
    }
  }

  private findRule(toolId: string, permission: string, pattern: string, rules: Ruleset) {
    if (rules.length === 0 && SAFE_DEFAULT_TOOLS.has(toolId)) return undefined
    return evaluate(permission, pattern, rules)
  }

  private permissionForTool(toolId: string): string {
    if (toolId === "read" || toolId === "glob" || toolId === "grep") return "read"
    if (toolId === "write" || toolId === "edit" || toolId === "apply_patch" || toolId === "applypatch" || toolId === "todowrite" || toolId === "update_todos") return "edit"
    if (toolId === "bash") return "execute"
    return toolId
  }
}

function mutationPath(toolId: string, args: Record<string, unknown>, sessionId: string): string | undefined {
  if (toolId === "write" || toolId === "edit") {
    return typeof args.filePath === "string" ? args.filePath : undefined
  }
  if (toolId === "todowrite") {
    const sessionKey = createHash("sha256").update(sessionId, "utf8").digest("hex")
    return `.flowmind/todos/${sessionKey}.json`
  }
  return undefined
}

function recordArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function externalPermissionForTool(toolId: string): string {
  if (toolId === "flowmind.files.read" || toolId === "flowmind.files.search") return "read"
  if (toolId === "flowmind.files.write") return "edit"
  return toolId
}

function externalPatternForTool(toolId: string, args: unknown): string {
  const record = recordArgs(args)
  if (toolId === "flowmind.files.read" || toolId === "flowmind.files.write") {
    return typeof record.path === "string" ? record.path : "*"
  }
  if (toolId === "flowmind.files.search") {
    return typeof record.query === "string" ? record.query : "*"
  }
  return "*"
}
