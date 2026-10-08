import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TenantWorkspace } from "@flowmind/workspace"
import { WorkspaceSnapshotNotFoundError, WorkspaceSnapshotService } from "../workspace-snapshots"

describe("WorkspaceSnapshotService", () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  async function createWorkspace(): Promise<TenantWorkspace> {
    const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-snapshots-"))
    roots.push(root)
    return TenantWorkspace.open({ ownerId: "owner-a", rootPath: root })
  }

  it("stores snapshots in the owner workspace and restores them after a new service instance", async () => {
    const workspace = await createWorkspace()
    const file = workspace.relativePath("src/index.ts")
    await workspace.writeFile(file, "before")

    const id = await new WorkspaceSnapshotService(workspace).track(file, "baseline")
    await workspace.writeFile(file, "after")
    await new WorkspaceSnapshotService(workspace).restore(id)

    expect(await workspace.readText(file)).toBe("before")
    expect((await new WorkspaceSnapshotService(workspace).getHistory(file))[0]).toMatchObject({
      id,
      files: ["src/index.ts"],
      description: "baseline",
    })
    await workspace.close()
  })

  it("returns a workspace-relative diff against the newest snapshot", async () => {
    const workspace = await createWorkspace()
    const file = workspace.relativePath("notes.txt")
    await workspace.writeFile(file, "before\n")
    await new WorkspaceSnapshotService(workspace).track(file)
    await workspace.writeFile(file, "after\n")

    const diff = await new WorkspaceSnapshotService(workspace).diff(file)
    expect(diff).toContain("-before")
    expect(diff).toContain("+after")
    expect(diff).not.toContain(workspace.ownerId)
    await workspace.close()
  })

  it("rejects host paths and unknown snapshot identifiers", async () => {
    const workspace = await createWorkspace()
    const service = new WorkspaceSnapshotService(workspace)

    await expect(service.track("/etc/passwd")).rejects.toMatchObject({ code: "INVALID_PATH" })
    await expect(service.restore("snap_not-a-uuid")).rejects.toBeInstanceOf(WorkspaceSnapshotNotFoundError)
    await workspace.close()
  })
})
