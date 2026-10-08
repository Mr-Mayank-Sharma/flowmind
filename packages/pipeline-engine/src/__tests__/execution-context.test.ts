import { describe, expect, it, vi } from "vitest"
import { PipelineEngine } from "../engine"
import { executeNode, getRunner } from "../runners"
import type { ExecutionContext, PipelineGraph, PipelineNode } from "../types"
import { makeOwnerContext } from "./owner-context"

function makeContext(ownerContext: unknown = makeOwnerContext()): ExecutionContext {
  return {
    runId: "run",
    pipelineId: "pipeline",
    ownerContext,
    graph: { nodes: [], edges: [] },
    input: {},
    outputs: new Map(),
    variables: {},
    staticData: {},
    nodeStaticData: new Map(),
    binaryData: new Map(),
    abortSignal: new AbortController().signal,
  } as ExecutionContext
}

const manualNode: PipelineNode = {
  id: "manual",
  type: "manualTrigger",
  label: "Manual",
  position: { x: 0, y: 0 },
  config: {},
}

describe("owner-bound pipeline execution context", () => {
  it("fails closed when PipelineEngine has no authenticated owner context", async () => {
    const result = await new PipelineEngine().execute("run", "pipeline", { nodes: [manualNode], edges: [] }, {})

    expect(result.status).toBe("error")
    expect(result.error).toContain("authenticated owner-bound context")
  })

  it("fails closed when a runner receives no owner context", async () => {
    const result = await executeNode(manualNode, makeContext(null))

    expect(result.error).toContain("authenticated owner-bound context")
    await expect(getRunner("manualTrigger")!(manualNode, makeContext(null))).rejects.toMatchObject({
      code: "MISSING_OWNER_CONTEXT",
    })
  })

  it("rejects a workspace owned by a different authenticated owner", async () => {
    const ownerContext = makeOwnerContext()
    const mismatchedContext = {
      ...ownerContext,
      workspace: { ownerId: "owner-b", id: "owner-b-workspace" },
    }

    const result = await executeNode(manualNode, makeContext(mismatchedContext))

    expect(result.error).toContain("workspace belongs to \"owner-b\"")
    expect(result.output).toEqual({ error: result.error })
  })

  it("does not use owner fields supplied through pipeline input", async () => {
    const parentContext = vi.fn(async (_pipelineId: string, _input: unknown, context: ExecutionContext) => ({
      ownerId: context.ownerContext.ownerId,
      sessionOwnerId: context.ownerContext.session.ownerId,
    }))
    const engine = new PipelineEngine({
      ownerContext: makeOwnerContext("owner-a"),
      subPipelineRunner: { run: parentContext },
    })
    const graph: PipelineGraph = {
      nodes: [{
        id: "child",
        type: "subPipeline",
        label: "Child",
        position: { x: 0, y: 0 },
        config: { pipelineId: "child-pipeline" },
      }],
      edges: [],
    }

    const result = await engine.execute("run", "pipeline", graph, {
      ownerId: "owner-b",
      workspace: { ownerId: "owner-b" },
      sessionId: "attacker-session",
    })

    expect(result.status).toBe("success")
    expect(parentContext).toHaveBeenCalledOnce()
    expect(result.outputs[0]?.output).toMatchObject({
      result: { ownerId: "owner-a", sessionOwnerId: "owner-a" },
    })
  })

  it("executes a valid owner-scoped pipeline", async () => {
    const result = await new PipelineEngine({ ownerContext: makeOwnerContext("owner-a") }).execute(
      "run",
      "pipeline",
      { nodes: [manualNode], edges: [] },
      {},
    )

    expect(result.status).toBe("success")
    expect(result.outputs[0]?.output).toMatchObject({ triggered: true, source: "manual" })
  })
})
