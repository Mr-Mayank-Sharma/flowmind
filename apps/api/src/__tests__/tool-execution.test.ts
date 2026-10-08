import { describe, expect, it, vi } from "vitest"
import type { ToolDef } from "@flowmind/tool-system"
import type { TenantWorkspace } from "@flowmind/workspace"
import type { ToolPermissionState, ToolSessionRecord } from "../services/tool-sessions"
import { ToolExecutionDeniedError, ToolExecutionService } from "../services/tool-execution"

const session: ToolSessionRecord = {
  id: "tool-session-owner-1",
  ownerId: "owner-a",
  status: "ACTIVE",
  expiresAt: new Date(Date.now() + 60_000),
  closedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

function permissionState(rules: ToolPermissionState["rules"] = []): ToolPermissionState {
  return {
    ownerId: "owner-a",
    version: 1,
    rules,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function createService(tool: ToolDef, rules: ToolPermissionState["rules"] = []) {
  const sessions = {
    create: vi.fn(async () => session),
    requireActive: vi.fn(async () => session),
    getPermissionState: vi.fn(async () => permissionState(rules)),
    appendMessage: vi.fn(async () => ({ id: 1, sessionId: session.id, type: "message_added", data: {}, createdAt: new Date() })),
  }
  const registry = { get: vi.fn(() => tool) }
  const service = new ToolExecutionService(
    sessions as never,
    registry,
    async (_ownerId, action) => action(undefined as never),
  )
  return { service, sessions, registry }
}

function makeTool(id: string): ToolDef {
  return {
    id,
    description: id,
    parameters: {},
    execute: vi.fn(async (_args, context) => {
      await context.ask({ permission: id, patterns: [id], always: [], metadata: {} })
      return { title: id, output: `ran ${id}`, metadata: {} }
    }),
  }
}

describe("ToolExecutionService", () => {
  it("creates an owner-bound session and dispatches safe tools through the service", async () => {
    const tool = makeTool("websearch")
    const { service, sessions } = createService(tool)

    const result = await service.execute({ ownerId: "owner-a", toolId: "websearch", args: { query: "bounded" } })

    expect(result.session.id).toBe(session.id)
    expect(result.result.output).toBe("ran websearch")
    expect(sessions.create).toHaveBeenCalledWith("owner-a")
    expect(tool.execute).toHaveBeenCalledWith(
      { query: "bounded" },
      expect.objectContaining({ ownerId: "owner-a", sessionId: session.id }),
    )
  })

  it("fails before dispatch when the current owner policy denies the tool", async () => {
    const tool = makeTool("websearch")
    const { service } = createService(tool, [{ permission: "websearch", pattern: "*", action: "deny" }])

    await expect(service.execute({ ownerId: "owner-a", toolId: "websearch", args: {} }))
      .rejects.toBeInstanceOf(ToolExecutionDeniedError)
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it("rejects tools outside the server ceiling before creating session state", async () => {
    const tool = makeTool("plugin_shell")
    const { service, sessions } = createService(tool)

    await expect(service.execute({ ownerId: "owner-a", toolId: "plugin_shell", args: {} }))
      .rejects.toThrow("server execution ceiling")
    expect(sessions.create).not.toHaveBeenCalled()
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it("rejects a workspace capability owned by another actor", async () => {
    const tool = makeTool("read")
    const { service } = createService(tool)
    const foreignWorkspace = { ownerId: "owner-b" } as unknown as TenantWorkspace

    await expect(service.execute({ ownerId: "owner-a", toolId: "read", args: {}, workspace: foreignWorkspace }))
      .rejects.toThrow("does not belong to the execution owner")
    expect(tool.execute).not.toHaveBeenCalled()
  })
})
