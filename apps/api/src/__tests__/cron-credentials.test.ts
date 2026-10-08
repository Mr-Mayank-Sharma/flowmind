import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { safeInferenceError } from "@flowmind/llm-router"
import type { LLMProvider } from "@flowmind/pipeline-engine"

const mocks = vi.hoisted(() => ({
  jobs: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  pipelines: { findUnique: vi.fn(), update: vi.fn() },
  runs: { create: vi.fn(), update: vi.fn() },
  schedule: vi.fn(), validate: vi.fn(), buildProvider: vi.fn(), buildMedia: vi.fn(), execute: vi.fn(), options: vi.fn(),
  register: vi.fn(), unregister: vi.fn(), openContext: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock("@flowmind/db", () => ({ prisma: { cronJob: mocks.jobs, pipeline: mocks.pipelines, pipelineRun: mocks.runs } }))
vi.mock("node-cron", () => ({ default: { schedule: mocks.schedule, validate: mocks.validate } }))
vi.mock("@flowmind/pipeline-engine", () => ({ PipelineEngine: class {
  constructor(options: { llm: LLMProvider }) { mocks.options(options) }
  execute = mocks.execute
} }))
vi.mock("../lib/llm-factory", () => ({
  buildLLMProvider: mocks.buildProvider, normalizeGraph: (graph: unknown) => graph,
  publicInferenceError: (error: unknown) => safeInferenceError(error),
}))
vi.mock("../services/active-runs", () => ({ registerActiveRun: mocks.register, unregisterActiveRun: mocks.unregister }))
vi.mock("../services/pipeline-execution-context", () => ({ openPipelineExecutionContext: mocks.openContext }))
vi.mock("../services/provider-media", () => ({ buildMediaProvider: mocks.buildMedia }))
vi.mock("../infrastructure", () => ({ logger: { child: () => mocks.log } }))

import { getCronScheduler } from "../services/cron-scheduler"

const job = { id: "job-A", userId: "alice", pipelineId: "pipeline-A", expression: "* * * * *", isActive: true }
const pipeline = { id: "pipeline-A", userId: "alice", graph: { nodes: [], edges: [] } }
let callbacks: Array<() => Promise<void>>

beforeEach(() => {
  vi.resetAllMocks()
  callbacks = []
  mocks.validate.mockReturnValue(true)
  mocks.schedule.mockImplementation((_expression: string, callback: () => Promise<void>) => {
    callbacks.push(callback)
    return { stop: vi.fn() }
  })
  mocks.jobs.findMany.mockResolvedValue([job])
  mocks.jobs.findUnique.mockResolvedValue(job)
  mocks.pipelines.findUnique.mockResolvedValue(pipeline)
  mocks.runs.create.mockResolvedValue({ id: "run-A" })
  mocks.runs.update.mockResolvedValue({})
  mocks.jobs.update.mockResolvedValue({})
  mocks.pipelines.update.mockResolvedValue({})
  mocks.execute.mockResolvedValue({ status: "success", outputs: [], durationMs: 1 })
  mocks.openContext.mockImplementation(async (ownerId: string, record: { run: { id: string } }) => ({
    ownerContext: {
      ownerId,
      workspace: { ownerId, id: `${ownerId}-workspace` },
      capability: { ownerId, id: `pipeline-run:${record.run.id}` },
      policy: { ownerId, id: `${ownerId}-policy` },
      session: { ownerId, id: `pipeline-run:${record.run.id}` },
    },
    close: vi.fn(),
  }))
  mocks.buildProvider.mockImplementation((owner: string) => ({ complete: vi.fn(async () => ({ content: owner, model: "custom" })) }))
  mocks.buildMedia.mockImplementation(() => ({ generateImage: vi.fn(), transcribeAudio: vi.fn() }))
})
afterEach(() => getCronScheduler().stop())

describe("credential ownership at cron firing", () => {
  it("does not acquire an owner facade at scheduling or rescheduling", async () => {
    await getCronScheduler().start()
    getCronScheduler().reschedule(job.id, job.expression, job.pipelineId)
    expect(mocks.buildProvider).not.toHaveBeenCalled()
    expect(mocks.buildMedia).not.toHaveBeenCalled()
    expect(mocks.jobs.findUnique).not.toHaveBeenCalled()
  })
  it("reloads the current job owner, not the scheduler caller or a captured key", async () => {
    await getCronScheduler().start()
    mocks.jobs.findUnique.mockResolvedValueOnce({ ...job, userId: "bob" })
    mocks.pipelines.findUnique.mockResolvedValueOnce({ ...pipeline, userId: "bob" })
    await callbacks[0]!()
    expect(mocks.jobs.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: job.id } })
    expect(mocks.buildProvider).toHaveBeenCalledExactlyOnceWith("bob")
    expect(mocks.runs.create).toHaveBeenCalledTimes(1)
    expect(mocks.buildMedia).toHaveBeenCalledExactlyOnceWith("bob")
    expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({
      ownerContext: expect.objectContaining({ ownerId: "bob" }),
      llm: mocks.buildProvider.mock.results[0]!.value,
      media: mocks.buildMedia.mock.results[0]!.value,
    }))
  })
  it("creates a fresh actor-bound facade on every firing", async () => {
    await getCronScheduler().start()
    await callbacks[0]!()
    await callbacks[0]!()
    expect(mocks.buildProvider.mock.calls).toEqual([["alice"], ["alice"]])
    expect(mocks.options.mock.calls[0]![0].llm).not.toBe(mocks.options.mock.calls[1]![0].llm)
    expect(mocks.buildMedia.mock.calls).toEqual([["alice"], ["alice"]])
    expect(mocks.options.mock.calls[0]![0].media).not.toBe(mocks.options.mock.calls[1]![0].media)
  })
  it.each([null, { ...job, isActive: false }, { ...job, pipelineId: "changed-pipeline" }])("does not dispatch a deleted, disabled or stale-association job", async (current) => {
      await getCronScheduler().start()
      mocks.jobs.findUnique.mockResolvedValueOnce(current)
      await callbacks[0]!()
      expect(mocks.runs.create).not.toHaveBeenCalled()
      expect(mocks.buildProvider).not.toHaveBeenCalled()
      expect(mocks.execute).not.toHaveBeenCalled()
    })
  it("denies a job whose owner does not own its associated pipeline", async () => {
    await getCronScheduler().start()
    mocks.pipelines.findUnique.mockResolvedValueOnce({ ...pipeline, userId: "bob" })
    await callbacks[0]!()
    expect(mocks.runs.create).not.toHaveBeenCalled()
    expect(mocks.buildProvider).not.toHaveBeenCalled()
  })
  it("terminally marks a created inference-failed run and sanitizes logs/output", async () => {
    await getCronScheduler().start()
    mocks.execute.mockRejectedValueOnce(new Error("provider echoed personal-alice-secret"))
    await callbacks[0]!()
    expect(mocks.runs.update).toHaveBeenCalledWith({
      where: { id: "run-A" },
      data: { status: "FAILED", output: { error: "The selected inference provider failed" }, completedAt: expect.any(Date) },
    })
    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith("run-A")
    expect(JSON.stringify([mocks.log.error.mock.calls, mocks.runs.update.mock.calls])).not.toContain("personal-alice-secret")
  })
  it("does not overwrite a terminal run when subsequent schedule metadata persistence fails", async () => {
    await getCronScheduler().start()
    mocks.jobs.update.mockRejectedValueOnce(new Error("job removed"))
    await callbacks[0]!()
    expect(mocks.runs.update).toHaveBeenCalledTimes(1)
    expect(mocks.runs.update.mock.calls[0]![0].data.status).toBe("SUCCESS")
  })
})
