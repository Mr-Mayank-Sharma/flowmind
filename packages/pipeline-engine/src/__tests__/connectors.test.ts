import { describe, it, expect } from "vitest"
import { executeNode } from "../runners"
import type { PipelineNode, ExecutionContext, PipelineWorkspaceCapability } from "../types"
import { makeOwnerContext } from "./owner-context"

function makeContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: "test-run",
    pipelineId: "test-pipeline",
    ownerContext: makeOwnerContext(),
    graph: { nodes: [], edges: [] },
    input: {},
    outputs: new Map(),
    variables: {},
    staticData: {},
    nodeStaticData: new Map(),
    binaryData: new Map(),
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

describe("sqliteQuery node", () => {
  function node(config: Record<string, unknown>): PipelineNode {
    return { id: "n1", type: "sqliteQuery", label: "SQLite", position: { x: 0, y: 0 }, config }
  }

  it("fails closed without an owner-scoped database adapter", async () => {
    const result = await executeNode(node({ file: "test.db", query: "SELECT 1" }), makeContext())
    expect(result.error).toMatch(/workspace database adapter/i)
    expect(result.output).toMatchObject({ error: expect.stringMatching(/workspace database adapter/i) })
  })

  it("does not infer a host database path from caller input", async () => {
    const result = await executeNode(node({ file: "../outside.db", query: "SELECT 1" }), makeContext())
    expect(result.error).toMatch(/workspace database adapter/i)
    expect(result.output).toMatchObject({ error: expect.stringMatching(/workspace database adapter/i) })
  })
})

describe("transform node", () => {
  function makeNode(config: Record<string, unknown>, id = "n1"): PipelineNode {
    return { id, type: "transform", label: "Transform", position: { x: 0, y: 0 }, config }
  }

  it("maps input fields via mapping", async () => {
    const prev: PipelineNode = { id: "prev", type: "httpRequest", label: "P", position: { x: 0, y: 0 }, config: {} }
    const ctx = makeContext()
    ctx.outputs.set("prev", { nodeId: "prev", nodeType: "httpRequest", output: { json: { name: "Ada", age: 36 } }, durationMs: 1, timestamp: Date.now() })
    ctx.graph = { nodes: [prev, makeNode({ mode: "map", mapping: { full: "{{ $json.name }}", years: "{{ $json.age }}" } })], edges: [{ id: "e", source: "prev", target: "n1" }] }
    const result = await executeNode(makeNode({ mode: "map", mapping: { full: "{{ $json.name }}", years: "{{ $json.age }}" } }), ctx)
    const out = result.output as any
    expect(out.result).toEqual({ full: "Ada", years: 36 })
  })

  function withPredecessor(data: unknown): { ctx: ExecutionContext; node: PipelineNode } {
    const prev: PipelineNode = { id: "prev", type: "httpRequest", label: "P", position: { x: 0, y: 0 }, config: {} }
    const ctx = makeContext()
    ctx.outputs.set("prev", { nodeId: "prev", nodeType: "httpRequest", output: data, durationMs: 1, timestamp: Date.now() })
    ctx.graph = { nodes: [prev, makeNode({})], edges: [{ id: "e1", source: "prev", target: "n1" }] }
    return { ctx, node: makeNode({}) }
  }

  it("selects a subset of keys", async () => {
    const { ctx } = withPredecessor({ json: { a: 1, b: 2, c: 3 } })
    const result = await executeNode(makeNode({ mode: "select", select: ["a", "c"] }), ctx)
    const out = result.output as any
    expect(out.result).toEqual({ a: 1, c: 3 })
  })

  it("renames keys", async () => {
    const { ctx } = withPredecessor({ json: { userId: 42, name: "Ada" } })
    const result = await executeNode(makeNode({ mode: "rename", rename: { id: "userId" } }), ctx)
    const out = result.output as any
    expect(out.result).toEqual({ id: 42, name: "Ada" })
  })

  it("computes a numeric summary", async () => {
    const { ctx } = withPredecessor({ json: { items: [{ qty: 2 }, { qty: 4 }, { qty: 6 }] } })
    const result = await executeNode(makeNode({ mode: "summary", summary: { qty: { sum: true, avg: true, count: true } } }), ctx)
    const out = result.output as any
    expect(out.result.summary).toMatchObject({ sum_qty: 12, avg_qty: 4, count: 3 })
  })
})

describe("fileIo node", () => {
  function workspace(): PipelineWorkspaceCapability {
    const files = new Map<string, Uint8Array>()
    return {
      ownerId: "owner-a",
      relativePath(input) {
        if (typeof input !== "string" || !input.trim()) throw new Error("A valid file path is required")
        const normalized = input.replaceAll("\\", "/")
        if (normalized.startsWith("/") || /^[a-z]:\//i.test(normalized)) throw new Error("Absolute paths are not allowed")
        if (normalized.split("/").some((part) => part === "..")) throw new Error("Path escapes the owner workspace")
        return normalized
      },
      async readFile(input) {
        const value = files.get(input)
        if (!value) throw new Error(`File does not exist: ${input}`)
        return value
      },
      async writeFile(input, value) {
        files.set(input, typeof value === "string" ? Buffer.from(value) : value)
      },
      async deleteFile(input) {
        files.delete(input)
      },
    }
  }

  function node(config: Record<string, unknown>): PipelineNode {
    return { id: "n1", type: "fileIo", label: "File", position: { x: 0, y: 0 }, config }
  }

  it("writes and reads a JSON file inside the root", async () => {
    const pipelineWorkspace = workspace()
    const context = makeContext({ pipelineWorkspace })
    const write = await executeNode(node({ action: "write", file: "out/data.json", data: { a: 1, b: "two" } }), context)
    expect((write.output as any).written).toBe(true)

    const read = await executeNode(node({ action: "read", file: "out/data.json" }), context)
    const out = read.output as any
    expect(out.data).toEqual({ a: 1, b: "two" })
    expect(out.size).toBeGreaterThan(0)
  })

  it("refuses a path that escapes the root via traversal", async () => {
    const result = await executeNode(node({ action: "write", file: "../../etc/evil.txt", data: "x" }), makeContext({ pipelineWorkspace: workspace() }))
    expect((result.output as any).error).toMatch(/escapes/i)
  })

  it("refuses an absolute path", async () => {
    const result = await executeNode(node({ action: "read", file: "C:/Windows/win.ini" }), makeContext({ pipelineWorkspace: workspace() }))
    expect((result.output as any).error).toMatch(/absolute/i)
  })

  it("fails closed when the workspace capability is absent", async () => {
    const result = await executeNode(node({ action: "read", file: "out/data.json" }), makeContext())
    expect((result.output as any).error).toMatch(/workspace capability/i)
  })
})
