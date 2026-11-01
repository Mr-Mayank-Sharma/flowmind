import { describe, it, expect, vi, afterEach } from "vitest";
import { PipelineEngine } from "../engine";
import type { PipelineGraph } from "../types";
import { makeOwnerContext } from "./owner-context";

afterEach(() => {
  vi.unstubAllGlobals();
});

const engine = new PipelineEngine({ ownerContext: makeOwnerContext() });

describe("PipelineEngine", () => {
  it("accepts empty inputs (returns success with no outputs)", async () => {
    const result = await engine.execute("r1", "p1", { nodes: [], edges: [] }, {});
    expect(result.status).toBe("success");
  });

  it("executes a simple trigger to httpRequest pipeline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      status: 200,
      statusText: "OK",
      headers: { entries: () => [["content-type", "application/json"]] },
      text: () => Promise.resolve(JSON.stringify({})),
    }));

    const graph: PipelineGraph = {
      nodes: [
        { id: "n1", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "n2", type: "httpRequest", label: "Fetch", position: { x: 200, y: 0 }, config: { url: "https://198.51.100.1/get" } },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    };

    const result = await engine.execute("r1", "p1", graph, {});
    expect(result.status).toBe("success");
    expect(result.outputs).toHaveLength(2);
    expect(result.outputs[0]!.nodeId).toBe("n1");
    expect(result.outputs[1]!.nodeId).toBe("n2");
    expect((result.outputs[1]!.output as any).status).toBe(200);
  });

  it("executes codeExecute node within a pipeline", async () => {
    const graph: PipelineGraph = {
      nodes: [
        { id: "n1", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "n2", type: "codeExecute", label: "Compute", position: { x: 200, y: 0 }, config: { language: "javascript", code: "return $json.value * 2" } },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    };

    const result = await engine.execute("r2", "p1", graph, { value: 21 });
    expect(result.status).toBe("success");
    const lastOutput = result.outputs[result.outputs.length - 1]!.output as any;
    expect(lastOutput.result).toBe(42);
  });

  it("executes condition and follows the path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      status: 200,
      statusText: "OK",
      headers: { entries: () => [["content-type", "application/json"]] },
      text: () => Promise.resolve(JSON.stringify({})),
    }));

    const graph: PipelineGraph = {
      nodes: [
        { id: "n1", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "n2", type: "condition", label: "Check", position: { x: 200, y: 0 }, config: { condition: "true" } },
        { id: "n3", type: "httpRequest", label: "Success", position: { x: 400, y: -100 }, config: { url: "https://198.51.100.1/get" } },
      ],
      edges: [
        { id: "e1", source: "n1", target: "n2" },
        { id: "e2", source: "n2", target: "n3" },
      ],
    };

    const result = await engine.execute("r3", "p1", graph, {});
    expect(result.status).toBe("success");
    expect(result.outputs).toHaveLength(3);
  });

  it("reports error when a node fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network error")));

    const graph: PipelineGraph = {
      nodes: [
        { id: "n1", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "n2", type: "httpRequest", label: "BadURL", position: { x: 200, y: 0 }, config: { url: "https://nonexistent.invalid" } },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
    };

    const result = await engine.execute("r4", "p1", graph, {});
    expect(result.status).toBe("error");
    expect(result.outputs[1]!.error).toBeDefined();
  });

  it("returns runId and timing info", async () => {
    const graph: PipelineGraph = {
      nodes: [
        { id: "n1", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
      ],
      edges: [],
    };

    const result = await engine.execute("r5", "p1", graph, {});
    expect(result.runId).toBe("r5");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.startedAt).toBeLessThanOrEqual(result.completedAt!);
  });
});

describe("PipelineEngine branch selection", () => {
  it("executes only the selected condition branch", async () => {
    const graph: PipelineGraph = {
      nodes: [
        { id: "start", type: "manualTrigger", label: "Start", position: { x: 0, y: 0 }, config: {} },
        { id: "check", type: "condition", label: "Check", position: { x: 0, y: 0 }, config: { condition: "false" } },
        { id: "yes", type: "transform", label: "Yes", position: { x: 0, y: 0 }, config: { mode: "map", mapping: { value: "{{ $json.x }}" } } },
        { id: "no", type: "transform", label: "No", position: { x: 0, y: 0 }, config: { mode: "map", mapping: { value: "{{ $json.x }}" } } },
      ],
      edges: [
        { id: "a", source: "start", target: "check" },
        { id: "b", source: "check", target: "yes", sourceHandle: "true" },
        { id: "c", source: "check", target: "no", sourceHandle: "false" },
      ],
    }
    const result = await new PipelineEngine({ ownerContext: makeOwnerContext() }).execute("r", "p", graph, {})
    expect(result.status).toBe("success")
    expect(result.outputs.find((output) => output.nodeId === "yes")?.output).toMatchObject({ skipped: true })
    expect(result.outputs.find((output) => output.nodeId === "no")?.output).not.toMatchObject({ skipped: true })
  })
})


describe("PipelineEngine flow scopes", () => {
  it("isolates branch and loop expression variables", async () => {
    const branchGraph: PipelineGraph = {
      nodes: [
        { id: "fork", type: "parallelFork", label: "Fork", position: { x: 0, y: 0 }, config: { items: ["a", "b"] } },
        { id: "branch", type: "transform", label: "Branch", position: { x: 100, y: 0 }, config: { mode: "map", mapping: { item: "{{ $branch.item }}", index: "{{ $branch.index }}" } } },
      ],
      edges: [{ id: "fork-branch", source: "fork", target: "branch" }],
    }
    const branchResult = await new PipelineEngine({ ownerContext: makeOwnerContext() }).execute("branch-run", "p", branchGraph, {})
    const forkOutput = branchResult.outputs.find((output) => output.nodeId === "fork")?.output as { branches: Array<{ outputs?: Record<string, unknown> }> }
    expect(forkOutput.branches.map((branch) => (branch.outputs?.branch as { result: Record<string, unknown> }).result)).toEqual([
      { item: "a", index: 0 }, { item: "b", index: 1 },
    ])

    const loopGraph: PipelineGraph = {
      nodes: [
        { id: "loop", type: "loop", label: "Loop", position: { x: 0, y: 0 }, config: { iterations: 2 } },
        { id: "iteration", type: "transform", label: "Iteration", position: { x: 100, y: 0 }, config: { mode: "map", mapping: { item: "{{ $loop.item }}", index: "{{ $loop.index }}", total: "{{ $loop.total }}" } } },
      ],
      edges: [{ id: "loop-iteration", source: "loop", target: "iteration" }],
    }
    const loopResult = await new PipelineEngine({ ownerContext: makeOwnerContext() }).execute("loop-run", "p", loopGraph, {})
    const loopOutput = loopResult.outputs.find((output) => output.nodeId === "loop")?.output as { results: Array<{ outputs?: Record<string, unknown> }> }
    expect(loopOutput.results.map((iteration) => (iteration.outputs?.iteration as { result: Record<string, unknown> }).result)).toEqual([
      { item: 0, index: 0, total: 2 }, { item: 1, index: 1, total: 2 },
    ])
  })
})
