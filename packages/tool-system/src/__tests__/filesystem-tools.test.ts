import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { openTenantWorkspace, type TenantWorkspace } from "@flowmind/workspace"
import { createEditTool } from "../tools/edit"
import { createGlobTool } from "../tools/glob"
import { createReadTool } from "../tools/read"
import { createWriteTool } from "../tools/write"
import type { ToolContext } from "../types"

const roots: string[] = []
const workspaces: TenantWorkspace[] = []

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createWorkspace(ownerId = "owner-a"): Promise<{ workspace: TenantWorkspace; root: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-tool-system-"))
  roots.push(root)
  const workspace = await openTenantWorkspace({ ownerId, rootPath: path.join(root, ownerId) })
  workspaces.push(workspace)
  return { workspace, root }
}

function makeContext(workspace: TenantWorkspace, ownerId = workspace.ownerId): ToolContext {
  return {
    ownerId,
    workspace,
    sessionId: "session",
    messageId: "message",
    agent: "test",
    async ask() {},
    metadata() {},
  }
}

describe("owner-bound filesystem tools", () => {
  it("fails closed when a workspace capability is absent or belongs to another owner", async () => {
    const { workspace } = await createWorkspace()
    const contextWithoutWorkspace: ToolContext = {
      sessionId: "session",
      messageId: "message",
      agent: "test",
      async ask() {},
      metadata() {},
    }

    await expect(createReadTool().init().execute({ filePath: "file.txt" }, contextWithoutWorkspace)).rejects.toThrow(/workspace/i)
    await expect(createWriteTool().init().execute({ filePath: "file.txt", content: "x" }, contextWithoutWorkspace)).rejects.toThrow(/workspace/i)
    await expect(createReadTool().init().execute({ filePath: "file.txt" }, makeContext(workspace, "owner-b"))).rejects.toThrow(/owner/i)
  })

  it("reads, writes, edits, and globs within the owner workspace", async () => {
    const { workspace } = await createWorkspace()
    const context = makeContext(workspace)
    const write = createWriteTool().init()
    const read = createReadTool().init()
    const edit = createEditTool().init()
    const glob = createGlobTool().init()

    const written = await write.execute({ filePath: "docs/hello.txt", content: "hello world" }, context)
    expect(written.output).toContain("Created docs/hello.txt")
    await expect(read.execute({ filePath: "docs/hello.txt" }, context)).resolves.toMatchObject({
      output: expect.stringContaining("1: hello world"),
    })
    await edit.execute({ filePath: "docs/hello.txt", oldString: "world", newString: "workspace" }, context)
    await expect(workspace.readText(workspace.relativePath("docs/hello.txt"))).resolves.toBe("hello workspace")
    await expect(glob.execute({ pattern: "**/*.txt", path: "docs" }, context)).resolves.toMatchObject({
      output: "docs/hello.txt",
    })
  })

  it("rejects traversal, symlinks, and hard links without touching outside content", async () => {
    const { workspace, root } = await createWorkspace()
    const context = makeContext(workspace)
    const read = createReadTool().init()
    const write = createWriteTool().init()
    const ownerRoot = path.join(root, "owner-a")
    const outside = path.join(root, "outside.txt")

    await expect(read.execute({ filePath: "../outside.txt" }, context)).rejects.toThrow(/relative|invalid/i)
    await expect(read.execute({ filePath: "/etc/passwd" }, context)).rejects.toThrow(/relative|invalid/i)

    await writeFile(outside, "outside")
    await symlink(outside, path.join(ownerRoot, "linked.txt"))
    await link(outside, path.join(ownerRoot, "hard-linked.txt"))

    await expect(read.execute({ filePath: "linked.txt" }, context)).rejects.toThrow(/allowed|link/i)
    await expect(write.execute({ filePath: "hard-linked.txt", content: "changed" }, context)).rejects.toThrow(/link/i)
    await expect(readFile(outside, "utf8")).resolves.toBe("outside")
  })
})
