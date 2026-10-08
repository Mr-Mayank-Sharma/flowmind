import { chmod, link, mkdir, mkdtemp, readFile as readHostFile, rename, rm, symlink, unlink, writeFile as writeHostFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TenantWorkspace, WorkspaceError, openManagedTenantWorkspace, openTenantWorkspace, parseRelativePath, preflightManagedWorkspaceRoot } from "./index"

const roots: string[] = []
const workspaces: TenantWorkspace[] = []

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-workspace-"))
  roots.push(root)
  return root
}

async function openWorkspace(options: Parameters<typeof openTenantWorkspace>[0]): Promise<TenantWorkspace> {
  const workspace = await openTenantWorkspace(options)
  workspaces.push(workspace)
  return workspace
}

describe("parseRelativePath", () => {
  it("creates a strict relative reference", () => {
    expect(parseRelativePath("src/index.ts")).toBe("src/index.ts")
  })

  it.each(["", "/etc/passwd", "../outside", "a/../../outside", "a\\b", "C:secret", "a/./b", "a/../b", "CON.txt", "a/\u0000b", "a/."]) (
    "rejects unsafe path %j",
    (value: string) => {
      expect(() => parseRelativePath(value)).toThrow(WorkspaceError)
    },
  )
})

describe("TenantWorkspace", () => {
  it("reads, writes, lists and deletes only bounded owner files", async () => {
    const root = await createRoot()
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: path.join(root, "owner-a") })
    const file = workspace.relativePath("notes/hello.txt")

    await workspace.writeFile(file, "hello")
    expect(await workspace.readText(file)).toBe("hello")
    expect(await workspace.listFiles()).toEqual([
      { path: workspace.relativePath("notes"), kind: "directory", sizeBytes: null },
      { path: file, kind: "file", sizeBytes: 5 },
    ])
    await workspace.deleteFile(file)
    await expect(workspace.readFile(file)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("rejects traversal and oversized content without leaking host paths", async () => {
    const root = await createRoot()
    const workspace = await openWorkspace({
      ownerId: "owner-a",
      rootPath: path.join(root, "owner-a"),
      limits: { maxWriteBytes: 4, maxFileBytes: 4 },
    })
    expect(() => workspace.relativePath("../owner-b/secret.txt")).toThrowError(/relative path|invalid/i)
    await expect(workspace.writeFile(workspace.relativePath("small.txt"), "12345")).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })
    await expect(workspace.readFile(workspace.relativePath("missing.txt"))).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(workspace.readFile(workspace.relativePath("missing.txt"))).rejects.not.toThrow(root)
  })

  it("returns file metadata without changing byte-only read or listing contracts", async () => {
    const root = await createRoot()
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: path.join(root, "owner-a") })
    const file = workspace.relativePath("notes/hello.txt")
    await workspace.writeFile(file, "hello")

    const result = await workspace.readFileWithMetadata(file)
    expect(result.content).toEqual(Buffer.from("hello"))
    expect(result.sizeBytes).toBe(5)
    expect(new Date(result.modifiedAt).toISOString()).toBe(result.modifiedAt)
    expect(await workspace.readFile(file)).toEqual(result.content)
    expect(await workspace.listFiles({ includeMetadata: true })).toEqual([
      { path: workspace.relativePath("notes"), kind: "directory", sizeBytes: null, modifiedAt: expect.any(String) },
      { path: file, kind: "file", sizeBytes: 5, modifiedAt: result.modifiedAt },
    ])
    expect(await workspace.listFiles()).toEqual([
      { path: workspace.relativePath("notes"), kind: "directory", sizeBytes: null },
      { path: file, kind: "file", sizeBytes: 5 },
    ])
  })

  it("rejects oversized existing files through both read contracts", async () => {
    const root = await createRoot()
    const ownerRoot = path.join(root, "owner-a")
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: ownerRoot, limits: { maxFileBytes: 4 } })
    const file = workspace.relativePath("large.txt")
    await writeHostFile(path.join(ownerRoot, file), "12345")

    await expect(workspace.readFileWithMetadata(file)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })
    await expect(workspace.readFile(file)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" })
  })

  it("rejects final symlinks and does not follow them while listing", async () => {
    const root = await createRoot()
    const ownerRoot = path.join(root, "owner-a")
    const outside = path.join(root, "outside.txt")
    await mkdir(ownerRoot, { recursive: true, mode: 0o700 })
    await writeHostFile(outside, "private")
    await symlink(outside, path.join(ownerRoot, "link.txt"))
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: ownerRoot })

    await expect(workspace.readFile(workspace.relativePath("link.txt"))).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    await expect(workspace.listFiles()).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    expect(await readHostFile(outside, "utf8")).toBe("private")
  })

  it("provisions only a server-managed owner directory after a missing-root preflight", async () => {
    const root = await createRoot()
    const basePath = path.join(root, "managed")
    const before = await preflightManagedWorkspaceRoot({ ownerId: "owner-a", basePath })
    expect(before).toMatchObject({ status: "missing", reason: "base-missing" })

    const workspace = await openManagedTenantWorkspace({ ownerId: "owner-a", basePath })
    workspaces.push(workspace)
    expect(workspace.ownerId).toBe("owner-a")
    expect(await preflightManagedWorkspaceRoot({ ownerId: "owner-a", basePath })).toMatchObject({ status: "ready", reason: "verified" })
    await workspace.writeFile(workspace.relativePath("owned.txt"), "owned")
  })

  it("allows concurrent opens to race safely during first provisioning", async () => {
    const root = await createRoot()
    const basePath = path.join(root, "managed")
    const opened = await Promise.all(
      Array.from({ length: 4 }, () => openManagedTenantWorkspace({ ownerId: "owner-a", basePath })),
    )
    workspaces.push(...opened)

    expect(opened.map((workspace) => workspace.ownerId)).toEqual(["owner-a", "owner-a", "owner-a", "owner-a"])
    expect(await preflightManagedWorkspaceRoot({ ownerId: "owner-a", basePath })).toMatchObject({ status: "ready" })
  })

  it("blocks aliased or group-writable managed roots before opening them", async () => {
    const root = await createRoot()
    const target = path.join(root, "target")
    const alias = path.join(root, "alias")
    await mkdir(target, { mode: 0o700 })
    await symlink(target, alias)
    expect(await preflightManagedWorkspaceRoot({ ownerId: "owner-a", basePath: alias })).toMatchObject({ status: "blocked", reason: "base-symlink" })

    const unsafeBase = path.join(root, "unsafe")
    await mkdir(unsafeBase, { mode: 0o700 })
    await chmod(unsafeBase, 0o777)
    expect(await preflightManagedWorkspaceRoot({ ownerId: "owner-a", basePath: unsafeBase })).toMatchObject({ status: "blocked", reason: "base-permissions" })
    await expect(openManagedTenantWorkspace({ ownerId: "owner/a", basePath: unsafeBase })).rejects.toMatchObject({ code: "INVALID_OWNER" })
  })

  it("holds directory descriptors and rejects parent symlinks and hard links", async () => {
    const root = await createRoot()
    const ownerRoot = path.join(root, "owner-a")
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: ownerRoot })
    const outsideDirectory = path.join(root, "outside-directory")
    const outsideFile = path.join(root, "outside.txt")
    await mkdir(outsideDirectory, { mode: 0o700 })
    await writeHostFile(path.join(outsideDirectory, "secret.txt"), "private")
    await writeHostFile(outsideFile, "private")
    await symlink(outsideDirectory, path.join(ownerRoot, "linked-directory"))
    await link(outsideFile, path.join(ownerRoot, "linked-file.txt"))

    await expect(workspace.readFile(workspace.relativePath("linked-directory/secret.txt"))).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    await expect(workspace.readFile(workspace.relativePath("linked-file.txt"))).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    await expect(workspace.writeFile(workspace.relativePath("linked-file.txt"), "changed")).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    await expect(workspace.deleteFile(workspace.relativePath("linked-file.txt"))).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    await expect(workspace.listFiles()).rejects.toMatchObject({ code: "SYMLINK_NOT_ALLOWED" })
    expect(await readHostFile(outsideFile, "utf8")).toBe("private")
  })

  it("keeps concurrent parent replacement inside the owner root", async () => {
    const root = await createRoot()
    const ownerRoot = path.join(root, "owner-a")
    const outsideRoot = path.join(root, "outside-owner")
    const nestedPath = path.join(ownerRoot, "nested")
    const ownerReadPath = path.join(nestedPath, "read.txt")
    const outsideReadPath = path.join(outsideRoot, "read.txt")
    const outsideEditPath = path.join(outsideRoot, "edit.txt")
    await mkdir(nestedPath, { recursive: true, mode: 0o700 })
    await mkdir(outsideRoot, { recursive: true, mode: 0o700 })
    await writeHostFile(ownerReadPath, "owner-content")
    await writeHostFile(outsideReadPath, "outside-content")
    await writeHostFile(outsideEditPath, "outside-original")
    const workspace = await openWorkspace({ ownerId: "owner-a", rootPath: ownerRoot })
    const readPath = workspace.relativePath("nested/read.txt")
    const editPath = workspace.relativePath("nested/edit.txt")
    const movedPath = path.join(ownerRoot, ".nested-race-moved")

    const swapParent = async (): Promise<number> => {
      let successfulSymlinkSwaps = 0
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await rename(nestedPath, movedPath)
        let linkCreated = false
        try {
          try {
            await symlink(outsideRoot, nestedPath)
            linkCreated = true
            successfulSymlinkSwaps += 1
          } catch (error) {
            if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        } finally {
          if (linkCreated) {
            await unlink(nestedPath)
          } else {
            await rm(nestedPath, { force: true, recursive: true })
          }
          await rename(movedPath, nestedPath)
        }
      }
      return successfulSymlinkSwaps
    }

    const runOperations = async (): Promise<void> => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const [readResult] = await Promise.allSettled([
          workspace.readText(readPath),
          workspace.writeFile(editPath, `owner-edit-${attempt}`),
        ])
        if (readResult.status === "fulfilled") expect(readResult.value).toBe("owner-content")
      }
    }

    const [symlinkSwaps] = await Promise.all([swapParent(), runOperations()])
    expect(symlinkSwaps).toBeGreaterThan(0)
    expect(await readHostFile(outsideReadPath, "utf8")).toBe("outside-content")
    expect(await readHostFile(outsideEditPath, "utf8")).toBe("outside-original")

    const createdPath = workspace.relativePath("nested/delete-me.txt")
    await workspace.writeFile(createdPath, "owner-created")
    expect(await workspace.readText(createdPath)).toBe("owner-created")
    await workspace.deleteFile(createdPath)
    await expect(workspace.readFile(createdPath)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})
