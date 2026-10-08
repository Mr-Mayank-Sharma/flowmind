import type { Permission } from "@flowmind/permission"
import { TenantWorkspace, WorkspaceError } from "@flowmind/workspace"

export interface ToolContext {
  readonly ownerId?: string
  readonly workspace?: TenantWorkspace
  sessionId: string
  messageId: string
  agent: string
  callId?: string
  extra?: Record<string, unknown>
  ask(input: Omit<Permission.Request, "id" | "sessionId" | "tool">): Promise<void>
  metadata(input: { title?: string; metadata?: Record<string, unknown> }): void
}

export function requireToolWorkspace(ctx: ToolContext): TenantWorkspace {
  if (!ctx.ownerId) throw new WorkspaceError("INVALID_OWNER", "Tool execution requires a workspace owner")
  if (!(ctx.workspace instanceof TenantWorkspace)) {
    throw new WorkspaceError("INVALID_ROOT", "Tool execution requires an owner-bound workspace capability")
  }
  if (ctx.workspace.ownerId !== ctx.ownerId) {
    throw new WorkspaceError("INVALID_OWNER", "Tool workspace does not belong to the execution owner")
  }
  return ctx.workspace
}

export function rejectUnboundedToolExecution(toolId: string): never {
  throw new WorkspaceError(
    "CONFINEMENT_UNAVAILABLE",
    `Tool ${toolId} is unavailable without a verified bounded execution capability`,
  )
}

export interface ExecuteResult {
  title: string
  output: string
  metadata: Record<string, unknown>
  attachments?: Array<{ type: string; mime: string; data: string; filename: string }>
}

export interface ToolDef {
  id: string
  description: string
  parameters: Record<string, unknown>
  jsonSchema?: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult>
}

export interface ToolInfo {
  id: string
  init: () => ToolDef
}
