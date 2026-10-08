import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  authSessionFindFirst: vi.fn(),
  pipelineRunFindFirst: vi.fn(),
  permissionFindUnique: vi.fn(),
  openOwnerWorkspace: vi.fn(),
}))

vi.mock("@flowmind/db", () => ({
  prisma: {
    authSession: { findFirst: mocks.authSessionFindFirst },
    pipelineRun: { findFirst: mocks.pipelineRunFindFirst },
    toolPermissionPolicy: { findUnique: mocks.permissionFindUnique },
  },
}))

vi.mock("../tenant-workspace", () => ({
  openOwnerWorkspace: mocks.openOwnerWorkspace,
}))

import {
  createPipelineOwnerContext,
  loadOwnerVerifiedPipelineExecutionRecord,
  openPipelineExecutionContext,
} from "../pipeline-execution-context"

const ownerId = "owner-a"

function executionRecord() {
  return {
    pipeline: { id: "pipeline-a", userId: ownerId },
    run: { id: "run-a", pipelineId: "pipeline-a" },
    session: { id: "session-a", ownerId },
  }
}

describe("pipeline execution owner context", () => {
  const closeWorkspace = vi.fn(async () => undefined)

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.openOwnerWorkspace.mockResolvedValue({ ownerId, id: "workspace-a", close: closeWorkspace })
    mocks.permissionFindUnique.mockResolvedValue({
      ownerId,
      version: 1,
      rules: [],
      createdAt: new Date("2026-10-07T12:00:00.000Z"),
      updatedAt: new Date("2026-10-07T12:00:00.000Z"),
    })
  })

  it("rejects a missing authenticated owner before opening a workspace", async () => {
    await expect(createPipelineOwnerContext(undefined, executionRecord())).rejects.toMatchObject({
      code: "MISSING_OWNER_CONTEXT",
    })
    expect(mocks.openOwnerWorkspace).not.toHaveBeenCalled()
  })

  it("rejects pipeline, run, and session owner mismatches", async () => {
    await expect(createPipelineOwnerContext(ownerId, {
      ...executionRecord(),
      pipeline: { id: "pipeline-a", userId: "owner-b" },
    })).rejects.toMatchObject({ code: "OWNER_MISMATCH" })

    await expect(createPipelineOwnerContext(ownerId, {
      ...executionRecord(),
      run: { id: "run-a", pipelineId: "pipeline-b" },
    })).rejects.toMatchObject({ code: "OWNER_MISMATCH" })

    await expect(createPipelineOwnerContext(ownerId, {
      ...executionRecord(),
      session: { id: "session-a", ownerId: "owner-b" },
    })).rejects.toMatchObject({ code: "OWNER_MISMATCH" })
    expect(mocks.openOwnerWorkspace).not.toHaveBeenCalled()
  })

  it("uses the authenticated owner rather than caller-owned path or user fields", async () => {
    const context = await createPipelineOwnerContext(ownerId, {
      ...executionRecord(),
      rootPath: "/outside-owner-workspace",
      _userId: "owner-b",
    })

    expect(context.ownerId).toBe(ownerId)
    expect(context.workspace.ownerId).toBe(ownerId)
    expect(mocks.openOwnerWorkspace).toHaveBeenCalledWith(ownerId)
  })

  it("returns all owner-bound references and closes the workspace", async () => {
    const handle = await openPipelineExecutionContext(ownerId, executionRecord())

    expect(handle.ownerContext).toMatchObject({
      ownerId,
      workspace: { ownerId, id: "workspace-a" },
      capability: { ownerId, id: "pipeline-run:run-a" },
      policy: { ownerId, id: "tool-policy:1" },
      session: { ownerId, id: "session-a" },
    })

    await handle.close()
    expect(closeWorkspace).toHaveBeenCalledOnce()
  })

  it("loads the run and authenticated session with durable owner constraints", async () => {
    mocks.pipelineRunFindFirst.mockResolvedValue({
      id: "run-a",
      pipelineId: "pipeline-a",
      pipeline: { id: "pipeline-a", userId: ownerId },
    })
    mocks.authSessionFindFirst.mockResolvedValue({ id: "auth-a", userId: ownerId })

    const record = await loadOwnerVerifiedPipelineExecutionRecord({
      ownerId,
      pipelineId: "pipeline-a",
      runId: "run-a",
      authSessionId: "auth-a",
    })

    expect(record).toEqual({
      pipeline: { id: "pipeline-a", userId: ownerId },
      run: { id: "run-a", pipelineId: "pipeline-a" },
      session: { id: "auth-a", ownerId },
    })
    expect(mocks.pipelineRunFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "run-a",
        pipelineId: "pipeline-a",
        pipeline: { id: "pipeline-a", userId: ownerId },
      },
    }))
    expect(mocks.authSessionFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "auth-a", userId: ownerId }),
    }))
  })
})
