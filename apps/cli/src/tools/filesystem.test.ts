import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { openTenantWorkspace, type TenantWorkspace } from "@flowmind/workspace"
import { createToolContext, executeTool, registerAllTools, type ToolContext } from "./index.js"

const roots: string[] = []
const workspaces: TenantWorkspace[] = []

beforeAll(() => {
  registerAllTools()
})

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createWorkspace(ownerId = "owner-a"): Promise<{ context: ToolContext; root: string; workspace: TenantWorkspace }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-cli-workspace-"))
  roots.push(root)
  const workspace = await openTenantWorkspace({ ownerId, rootPath: path.join(root, ownerId) })
  workspaces.push(workspace)
  return { context: createToolContext(ownerId, workspace), root, workspace }
}

describe("owner-bound CLI filesystem tools", () => {
  it("fails closed when owner or workspace context is missing or mismatched", async () => {
    const { context, workspace } = await createWorkspace()
    const withoutContext = await executeTool("read_file", { path: "secret.txt" })
    const withoutOwner = await executeTool("write_file", { path: "secret.txt", content: "secret" }, undefined)
    const mismatchedContext: ToolContext = { ownerId: "owner-b", workspace }

    expect(withoutContext).toMatchObject({ success: false })
    expect(withoutContext.error).toMatch(/owner|workspace/i)
    expect(withoutOwner.error).toMatch(/owner|workspace/i)
    await expect(executeTool("read_file", { path: "secret.txt" }, mismatchedContext)).resolves.toMatchObject({ success: false })
    expect((await executeTool("read_file", { path: "secret.txt" }, mismatchedContext)).error).toMatch(/owner/i)
    expect(() => createToolContext("owner-b", workspace)).toThrow(/owner/i)
    expect(context.ownerId).toBe("owner-a")
  })

  it("reads, writes, lists, and searches only relative workspace content", async () => {
    const { context } = await createWorkspace()

    await expect(executeTool("write_file", { path: "docs/readme.md", content: "hello workspace" }, context)).resolves.toMatchObject({
      success: true,
    })
    await expect(executeTool("read_file", { path: "docs/readme.md" }, context)).resolves.toMatchObject({
      success: true,
      output: "1: hello workspace",
    })
    await expect(executeTool("list_files", { path: "docs" }, context)).resolves.toMatchObject({
      success: true,
      output: "[file] docs/readme.md",
    })
    await expect(executeTool("search_code", { pattern: "workspace", path: "docs", include: "*.md" }, context)).resolves.toMatchObject({
      success: true,
      output: "docs/readme.md:1: hello workspace",
    })
    await expect(executeTool("grep_code", { pattern: "hello", path: "docs" }, context)).resolves.toMatchObject({
      success: true,
      output: "docs/readme.md:1: hello workspace",
    })
  })

  it("rejects traversal and host search paths without touching host files", async () => {
    const { context } = await createWorkspace()
    const attempts = [
      executeTool("read_file", { path: "../outside.txt" }, context),
      executeTool("write_file", { path: "/tmp/outside.txt", content: "nope" }, context),
      executeTool("list_files", { path: "/etc" }, context),
      executeTool("search_code", { pattern: "root", path: "../../" }, context),
    ]

    const results = await Promise.all(attempts)
    for (const result of results) {
      expect(result.success).toBe(false)
      expect(result.error).toMatch(/relative|invalid|workspace/i)
    }
  })

  it("rejects symlinks and hard links for reads, writes, lists, and searches", async () => {
    const { context, root, workspace } = await createWorkspace()
    const ownerRoot = path.join(root, "owner-a")
    const outsideFile = path.join(root, "outside.txt")
    await writeFile(outsideFile, "private")
    await symlink(outsideFile, path.join(ownerRoot, "linked.txt"))
    await link(outsideFile, path.join(ownerRoot, "hard-linked.txt"))

    const symlinkRead = await executeTool("read_file", { path: "linked.txt" }, context)
    const hardLinkRead = await executeTool("read_file", { path: "hard-linked.txt" }, context)
    const hardLinkWrite = await executeTool("write_file", { path: "hard-linked.txt", content: "changed" }, context)
    const list = await executeTool("list_files", {}, context)
    const search = await executeTool("grep_code", { pattern: "private" }, context)

    expect(symlinkRead.error).toMatch(/link|allowed/i)
    expect(hardLinkRead.error).toMatch(/link|allowed/i)
    expect(hardLinkWrite.error).toMatch(/link|allowed/i)
    expect(list.error).toMatch(/link|allowed/i)
    expect(search.error).toMatch(/link|allowed/i)
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("private")
    expect(await workspace.readText(workspace.relativePath("hard-linked.txt")).catch(() => "blocked")).toBe("blocked")
  })

  it("keeps shell and uncompleted CLI mutation tools unavailable", async () => {
    const { context } = await createWorkspace()
    for (const [name, args] of [
      ["run_bash", { command: "printf should-not-run" }],
      ["edit_file", { path: "file.txt", oldString: "a", newString: "b" }],
      ["delete_file", { path: "file.txt" }],
      ["glob_files", { pattern: "**/*.ts" }],
    ] as const) {
      const result = await executeTool(name, args, context)
      expect(result.success).toBe(false)
      expect(result.error).toMatch(/unavailable/i)
      expect(result.data).toMatchObject({ code: "CONFINEMENT_UNAVAILABLE" })
    }
  })
})
