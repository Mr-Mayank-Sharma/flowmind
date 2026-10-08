import { afterEach, describe, expect, it, vi } from "vitest"
import { InferenceProviderError, ProviderCredentialError } from "@flowmind/llm-router"
import { PipelineEngine } from "../engine"
import { executeNode } from "../runners"
import type { ExecutionContext, PipelineNode, MediaProvider, LLMProvider } from "../types"
import { makeOwnerContext } from "./owner-context"

const textNodes = ["aiAgent", "contentWriter", "dataExtractor", "classifier", "summarizer", "webResearcher"] as const
const makeNode = (type: PipelineNode["type"], config: Record<string, unknown> = {}): PipelineNode => ({
  id: "inference", type, label: type, position: { x: 0, y: 0 }, config,
})
function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return { runId: "run", pipelineId: "pipeline", ownerContext: makeOwnerContext(), graph: { nodes: [], edges: [] }, input: {}, outputs: new Map(),
    variables: {}, staticData: {}, nodeStaticData: new Map(), binaryData: new Map(),
    abortSignal: new AbortController().signal, ...overrides }
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe("pipeline inference boundaries", () => {
  it.each(textNodes)("preserves the explicit provider/model for %s without local discovery", async (type) => {
    const network = vi.fn(async (_url: string) => new Response(JSON.stringify({ AbstractText: "" })))
    vi.stubGlobal("fetch", network)
    const complete = vi.fn(async (_request: Parameters<LLMProvider["complete"]>[0]) => ({ content: "FINAL_ANSWER: positive fixture", model: "custom-cloud", provider: "groq" }))
    const result = await executeNode(makeNode(type, { provider: "groq", model: "custom-cloud", query: "fixture" }), context({ llm: { complete } }))
    expect(result.error).toBeUndefined()
    expect(complete).toHaveBeenCalledTimes(1)
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ provider: "groq", model: "custom-cloud" })
    for (const [url] of network.mock.calls) expect(String(url)).not.toMatch(/\/api\/tags|\/llm\/generate/)
  })
  it.each(textNodes)("fails %s without an owner-scoped provider instead of issuing runtime inference", async (type) => {
    const network = vi.fn(async (_url: string) => new Response(JSON.stringify({ AbstractText: "" })))
    vi.stubGlobal("fetch", network)
    const result = await executeNode(makeNode(type, { provider: "openai", model: "custom" }), context())
    expect(result.error).toBe(new InferenceProviderError("PROVIDER_UNAVAILABLE").message)
    expect(result.output).toEqual({ error: result.error })
    for (const [url] of network.mock.calls) expect(String(url)).not.toContain("/llm/generate")
  })
  it("leaves an unspecified target to the owner facade instead of inventing tinyllama", async () => {
    const complete = vi.fn(async (_request: Parameters<LLMProvider["complete"]>[0]) => ({ content: "Local answer", model: "installed:latest", provider: "ollama" }))
    const result = await executeNode(makeNode("summarizer"), context({ llm: { complete } }))
    expect(result.error).toBeUndefined()
    expect(complete.mock.calls[0]?.[0]).not.toHaveProperty("model")
    expect(complete.mock.calls[0]?.[0]).not.toHaveProperty("provider")
  })
  it("preserves target and resolves afresh on every ReAct iteration", async () => {
    const complete = vi.fn().mockResolvedValueOnce({ content: "CALL_TOOL: currentTime({})", model: "custom" })
      .mockResolvedValueOnce({ content: "FINAL_ANSWER: done", model: "custom" })
    const result = await executeNode(makeNode("aiAgent", { provider: "openai", model: "custom" }), context({ llm: { complete } }))
    expect(result.error).toBeUndefined()
    expect(result.output).toMatchObject({ response: "done", iterations: 2, provider: "openai" })
    expect(complete).toHaveBeenCalledTimes(2)
    for (const [request] of complete.mock.calls) expect(request).toMatchObject({ provider: "openai", model: "custom" })
  })
  it.each([new ProviderCredentialError("MISSING_CREDENTIAL"), new ProviderCredentialError("UNREADABLE_CREDENTIAL"), new InferenceProviderError("EMPTY_RESPONSE")])("preserves actionable safe failures: $code", async (failure) => {
    const result = await executeNode(makeNode("summarizer"), context({ llm: { complete: vi.fn().mockRejectedValue(failure) } }))
    expect(result.error).toBe(failure.message)
    expect(result.output).toEqual({ error: failure.message })
  })
  it.each([{ model: 2 }, { model: "custom\n" }, { model: "x".repeat(257) }, { provider: "openai\n" }, { provider: 3 }])("rejects malformed target before calling inference", async (config) => {
    const complete = vi.fn()
    const result = await executeNode(makeNode("summarizer", config), context({ llm: { complete } }))
    expect(result.error).toBe(new InferenceProviderError("INVALID_REQUEST").message)
    expect(complete).not.toHaveBeenCalled()
  })
  it.each(["", " \n"])("fails on empty inference content", async (content) => {
    const result = await executeNode(makeNode("summarizer"), context({ llm: { complete: vi.fn(async () => ({ content, model: "custom" })) } }))
    expect(result.error).toBe(new InferenceProviderError("EMPTY_RESPONSE").message)
  })
  it("does not use HF_TOKEN when no owner media callback exists", async () => {
    vi.stubEnv("HF_TOKEN", "operator-not-authorized")
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    const result = await executeNode(makeNode("imageGenerator", { prompt: "fixture" }), context())
    expect(result.error).toBe(new InferenceProviderError("PROVIDER_UNAVAILABLE").message)
    expect(network).not.toHaveBeenCalled()
  })
  it("propagates media callbacks through full and single-node engine contexts", async () => {
    const generateImage = vi.fn(async () => ({ url: "data:image/png;base64,AQID", format: "png" as const }))
    const media: MediaProvider = { generateImage, transcribeAudio: vi.fn() }
    const engine = new PipelineEngine({ media, ownerContext: makeOwnerContext() })
    const node = makeNode("imageGenerator", { provider: "huggingface-inference", prompt: "fixture", model: "FLUX.1-dev" })
    const single = await engine.executeSingleNode("single", "pipeline", { nodes: [node], edges: [] }, node.id, {})
    expect(single.error).toBeUndefined()
    const trigger = { ...makeNode("manualTrigger"), id: "trigger" }
    const run = await engine.execute("run", "pipeline", { nodes: [trigger, node], edges: [{ id: "edge", source: trigger.id, target: node.id }] }, {})
    expect(run.status).toBe("success")
    expect(generateImage).toHaveBeenCalledTimes(2)
    expect(generateImage).toHaveBeenLastCalledWith("fixture", "FLUX.1-dev")
  })
  it("marks media failures and empty images as errors instead of successful URLs", async () => {
    const node = makeNode("imageGenerator", { prompt: "fixture" })
    const media: MediaProvider = { generateImage: vi.fn().mockRejectedValue(new Error("upstream echoed fixture-secret")), transcribeAudio: vi.fn() }
    const failed = await executeNode(node, context({ media }))
    expect(failed.error).toBe(new InferenceProviderError("UPSTREAM_ERROR").message)
    expect(JSON.stringify(failed)).not.toContain("fixture-secret")
    media.generateImage = vi.fn(async () => ({ url: "", format: "png" as const }))
    const empty = await executeNode(node, context({ media }))
    expect(empty.error).toBe(new InferenceProviderError("EMPTY_RESPONSE").message)
  })
})
