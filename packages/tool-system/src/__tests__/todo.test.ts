import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { openTenantWorkspace, type TenantWorkspace } from "@flowmind/workspace"
import { createTodoWriteTool } from "../tools/todo"
import type { ToolContext } from "../types"

const roots: string[] = []
const workspaces: TenantWorkspace[] = []

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createWorkspace(ownerId: string): Promise<TenantWorkspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-todo-tool-"))
  roots.push(root)
  const workspace = await openTenantWorkspace({ ownerId, rootPath: path.join(root, ownerId) })
  workspaces.push(workspace)
  return workspace
}

function makeContext(workspace: TenantWorkspace, sessionId = "session-a"): ToolContext {
  return {
    ownerId: workspace.ownerId,
    workspace,
    sessionId,
    messageId: "message",
    agent: "test",
    async ask() {},
    metadata() {},
  }
}

const todos = [{ content: "Bounded task", status: "in_progress", priority: "high" }]

describe("owner-bound todo tool", () => {
  it("persists session state inside the owner workspace", async () => {
    const workspace = await createWorkspace("owner-a")
    const tool = createTodoWriteTool().init()

    const result = await tool.execute({ todos }, makeContext(workspace))
    const entries = await workspace.listFiles()
    const stateEntry = entries.find((entry) => entry.path.endsWith(".json"))

    expect(result.output).toContain("Bounded task [high]")
    expect(stateEntry?.path.startsWith(".flowmind/todos/")).toBe(true)
    expect(stateEntry?.kind).toBe("file")
    await expect(workspace.readText(stateEntry!.path)).resolves.toContain("Bounded task")
  })

  it("does not share state between owners", async () => {
    const ownerA = await createWorkspace("owner-a")
    const ownerB = await createWorkspace("owner-b")
    const tool = createTodoWriteTool().init()

    await tool.execute({ todos }, makeContext(ownerA))
    await tool.execute({ todos: [] }, makeContext(ownerB))

    const ownerAFiles = await ownerA.listFiles()
    const ownerBFiles = await ownerB.listFiles()
    expect(ownerAFiles.some((entry) => entry.path.startsWith(".flowmind/todos/"))).toBe(true)
    expect(ownerBFiles.some((entry) => entry.path.startsWith(".flowmind/todos/"))).toBe(true)
  })

  it("fails closed without an owner workspace", async () => {
    const tool = createTodoWriteTool().init()
    const context = {
      sessionId: "session-a",
      messageId: "message",
      agent: "test",
      async ask() {},
      metadata() {},
    }

    await expect(tool.execute({ todos }, context)).rejects.toThrow(/workspace/i)
  })

  it("parses and bounds todo input at the tool boundary", async () => {
    const workspace = await createWorkspace("owner-a")
    const tool = createTodoWriteTool().init()

    await expect(tool.execute({ todos: [{ content: "bad", status: "unknown", priority: "high" }] }, makeContext(workspace)))
      .rejects.toThrow(/status/i)
    await expect(tool.execute({ todos: Array.from({ length: 101 }, () => todos[0]) }, makeContext(workspace)))
      .rejects.toThrow(/100-item/i)
  })
})
