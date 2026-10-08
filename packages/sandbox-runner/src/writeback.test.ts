import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { openTenantWorkspace, type RelativePath, type TenantWorkspace } from "@flowmind/workspace"
import {
  runAuthorizedSandbox,
  SANDBOX_LIMITS,
  type SandboxRunner,
  type SandboxRunResult,
  type SandboxWritebackAuthorization,
} from "."

const roots: string[] = []
const workspaces: TenantWorkspace[] = []

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function createWorkspace(): Promise<TenantWorkspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), "flowmind-writeback-"))
  roots.push(root)
  const workspace = await openTenantWorkspace({ ownerId: "owner-a", rootPath: path.join(root, "owner-a") })
  workspaces.push(workspace)
  return workspace
}

function request(ownerId: string) {
  return { ownerId, runtime: "python" as const, source: "print('ok')" }
}

function authorization(
  readPaths: readonly RelativePath[],
  writePaths: readonly RelativePath[],
  ownerId = "owner-a",
): SandboxWritebackAuthorization {
  return { ownerId, sessionId: "session-1", readPaths, writePaths }
}

function success(
  files: SandboxRunResult["files"] = [],
  deletedFiles: SandboxRunResult["deletedFiles"] = [],
): SandboxRunResult {
  return { ok: true, exitCode: 0, stdout: "ok", stderr: "", files, deletedFiles }
}

function runnerReturning(result: SandboxRunResult, onRun?: (request: Parameters<SandboxRunner["run"]>[0]) => Promise<void>): SandboxRunner {
  return {
    run: async (sandboxRequest) => {
      await onRun?.(sandboxRequest)
      return result
    },
  }
}

describe("authorized sandbox staging and writeback", () => {
  it("stages only authorized files and commits bounded edits and new files", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("src/main.py")
    const generatedPath = workspace.relativePath("output.txt")
    await workspace.writeFile(sourcePath, "before")
    let stagedPaths: readonly RelativePath[] = []
    const runner = runnerReturning(success([
      { path: sourcePath, contents: Buffer.from("after") },
      { path: generatedPath, contents: Buffer.from("generated") },
    ]), async (sandboxRequest) => {
      stagedPaths = sandboxRequest.files!.map((file) => file.path)
    })

    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath, generatedPath]),
      request: request("owner-a"),
      runner,
    })

    expect(outcome).toMatchObject({ status: "COMMITTED", changedPaths: [sourcePath, generatedPath], deletedPaths: [] })
    expect(stagedPaths).toEqual([sourcePath])
    expect(await workspace.readText(sourcePath)).toBe("after")
    expect(await workspace.readText(generatedPath)).toBe("generated")
  })

  it("rejects returned paths outside the write scope without changing the workspace", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    const outsidePath = workspace.relativePath("private.txt")
    await workspace.writeFile(sourcePath, "before")
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: request("owner-a"),
      runner: runnerReturning(success([{ path: outsidePath, contents: Buffer.from("nope") }])),
    })

    expect(outcome).toMatchObject({ status: "FAILED", code: "AUTHORIZATION_FAILED" })
    await expect(workspace.readFile(outsidePath)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await workspace.readText(sourcePath)).toBe("before")
  })

  it("requires an existing target to be staged before overwriting it", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    const targetPath = workspace.relativePath("target.txt")
    await workspace.writeFile(sourcePath, "source")
    await workspace.writeFile(targetPath, "original")
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [targetPath]),
      request: request("owner-a"),
      runner: runnerReturning(success([{ path: targetPath, contents: Buffer.from("changed") }])),
    })

    expect(outcome).toMatchObject({ status: "FAILED", code: "WRITEBACK_CONFLICT" })
    expect(await workspace.readText(targetPath)).toBe("original")
  })

  it("detects a workspace edit between staging and writeback", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    await workspace.writeFile(sourcePath, "before")
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: request("owner-a"),
      runner: runnerReturning(success([{ path: sourcePath, contents: Buffer.from("sandbox") }]), async () => {
        await workspace.writeFile(sourcePath, "concurrent")
      }),
    })

    expect(outcome).toMatchObject({ status: "FAILED", code: "WRITEBACK_CONFLICT" })
    expect(await workspace.readText(sourcePath)).toBe("concurrent")
  })

  it("commits deletions only for staged, authorized files", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("remove.txt")
    await workspace.writeFile(sourcePath, "remove")
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: request("owner-a"),
      runner: runnerReturning(success([], [sourcePath])),
    })

    expect(outcome).toMatchObject({ status: "COMMITTED", changedPaths: [], deletedPaths: [sourcePath] })
    await expect(workspace.readFile(sourcePath)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("leaves persisted bytes unchanged after a failed worker", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    await workspace.writeFile(sourcePath, "before")
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: request("owner-a"),
      runner: runnerReturning({ ok: false, exitCode: 1, stdout: "", stderr: "failed", files: [], deletedFiles: [] }),
    })

    expect(outcome).toMatchObject({ status: "FAILED", code: "RUN_FAILED", exitCode: 1 })
    expect(await workspace.readText(sourcePath)).toBe("before")
  })

  it("rejects oversized staged input before dispatch", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("large.bin")
    await workspace.writeFile(sourcePath, Buffer.alloc(SANDBOX_LIMITS.maxStagedBytes + 1))
    let dispatched = false
    const runner: SandboxRunner = { run: async () => { dispatched = true; return success() } }

    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], []),
      request: request("owner-a"),
      runner,
    })
    expect(outcome).toMatchObject({ status: "FAILED", code: "BUDGET_EXCEEDED" })
    expect(dispatched).toBe(false)
  })

  it("does not write after cancellation", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    await workspace.writeFile(sourcePath, "before")
    const controller = new AbortController()
    controller.abort()

    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: { ...request("owner-a"), signal: controller.signal },
      runner: runnerReturning(success([{ path: sourcePath, contents: Buffer.from("changed") }])),
    })
    expect(outcome).toMatchObject({ status: "FAILED", code: "CANCELLED", ownerId: "owner-a", sessionId: "session-1" })
    expect(await workspace.readText(sourcePath)).toBe("before")
  })

  it("fails before dispatch when the owner proof does not match the workspace", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    await workspace.writeFile(sourcePath, "before")
    let dispatched = false
    const runner: SandboxRunner = { run: async () => { dispatched = true; return success() } }

    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath], "owner-b"),
      request: request("owner-b"),
      runner,
    })
    expect(outcome).toMatchObject({ status: "FAILED", code: "AUTHORIZATION_FAILED", ownerId: "owner-b", sessionId: "session-1" })
    expect(dispatched).toBe(false)
  })

  it("never exposes host paths in outcomes", async () => {
    const workspace = await createWorkspace()
    const sourcePath = workspace.relativePath("source.py")
    await workspace.writeFile(sourcePath, "before")
    const invalidPath = "../outside" as unknown as RelativePath
    const outcome = await runAuthorizedSandbox({
      workspace,
      authorization: authorization([sourcePath], [sourcePath]),
      request: request("owner-a"),
      runner: runnerReturning(success([{ path: invalidPath, contents: Buffer.from("bad") }])),
    })

    expect(outcome).toMatchObject({ status: "FAILED", code: "PROTOCOL_ERROR" })
    expect(JSON.stringify(outcome)).not.toContain("/tmp")
  })
})
