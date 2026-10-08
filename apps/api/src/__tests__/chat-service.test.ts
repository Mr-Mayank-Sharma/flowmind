import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { MessageRole } from "@flowmind/shared"
import { InferenceProviderError, safeInferenceFailure } from "@flowmind/llm-router"

const mocks = vi.hoisted(() => ({
  facade: { id: "anthropic", baseUrl: "", complete: vi.fn(), stream: vi.fn() },
  target: vi.fn(), buildFacade: vi.fn(), runAgentLoop: vi.fn(), search: vi.fn(), toolRegistryAll: vi.fn(),
  fetch: vi.fn(), config: { agentRuntimeUrl: "http://agent.test", internalApiKey: "fixture-internal-service" },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock("@flowmind/llm-router", async (importOriginal) => ({
  ...await importOriginal<typeof import("@flowmind/llm-router")>(), runAgentLoop: mocks.runAgentLoop,
}))
vi.mock("@flowmind/context-engine", () => ({ ContextEngine: class { search = mocks.search } }))
vi.mock("@flowmind/tool-system", () => ({ toolRegistry: { all: mocks.toolRegistryAll } }))
vi.mock("../services/mcp-client", () => ({ listMcpAgentToolsForUser: vi.fn(async () => []) }))
vi.mock("../lib/config", () => ({ config: mocks.config }))
vi.mock("../lib/llm-factory", () => ({
  resolveInferenceTarget: mocks.target, buildOwnerProviderFacade: mocks.buildFacade,
  publicInferenceError: (error: unknown) => safeInferenceFailure(error),
}))
vi.mock("../infrastructure", () => ({
  logger: mocks.logger,
}))

import { ChatService } from "../services/ChatService"

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal("fetch", mocks.fetch)
  mocks.config.internalApiKey = "fixture-internal-service"
  mocks.search.mockResolvedValue([])
  mocks.toolRegistryAll.mockReturnValue([])
  mocks.target.mockResolvedValue({ provider: "anthropic", model: "custom-model" })
  mocks.buildFacade.mockReturnValue(mocks.facade)
  mocks.runAgentLoop.mockResolvedValue({ response: "Everything is fine", steps: [{ type: "tool_call", content: "tool()" }], iterations: 2 })
})
afterEach(() => vi.unstubAllGlobals())

const invoke = () => {
  const saveMessage = vi.fn().mockResolvedValue({ id: "assistant-1" })
  const callbacks = { onStep: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
  return { saveMessage, callbacks, result: new ChatService().sendMessageWithAgentLoop(
    { sessionId: "s1", content: "hello", userId: "u1", provider: "anthropic", model: "custom-model" }, saveMessage, callbacks,
  ) }
}

describe("ChatService.sendMessageWithAgentLoop", () => {
  it("flags unavailable inference as an error without fabricated success or runtime fallback", async () => {
    mocks.target.mockRejectedValueOnce(new InferenceProviderError("MODEL_UNAVAILABLE"))
    const { saveMessage, callbacks, result } = invoke()
    const resolved = await result
    expect(resolved.error).toBe(true)
    expect(resolved.reply).toContain("selected model is unavailable")
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(saveMessage).toHaveBeenNthCalledWith(1, MessageRole.USER, "hello")
    expect(saveMessage).toHaveBeenNthCalledWith(2, MessageRole.ASSISTANT, resolved.reply, { error: true })
    expect(mocks.runAgentLoop).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
  it("preserves success callbacks/history and the selected owner/provider/model", async () => {
    const { saveMessage, callbacks, result } = invoke()
    expect(await result).toMatchObject({ error: false, reply: "Everything is fine", iterations: 2 })
    expect(callbacks.onDone).toHaveBeenCalledWith(expect.objectContaining({ reply: "Everything is fine", error: false }))
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(saveMessage).toHaveBeenNthCalledWith(2, MessageRole.ASSISTANT, "Everything is fine", { error: false })
    expect(mocks.target).toHaveBeenCalledExactlyOnceWith({ provider: "anthropic", model: "custom-model" })
    expect(mocks.buildFacade).toHaveBeenCalledExactlyOnceWith("u1", { provider: "anthropic", model: "custom-model" })
    expect(mocks.runAgentLoop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: mocks.facade, model: "custom-model" }))
  })
  it("treats an empty answer as terminal failure rather than onDone success", async () => {
    mocks.runAgentLoop.mockResolvedValueOnce({ response: " ", steps: [], iterations: 1 })
    const { callbacks, result } = invoke()
    expect(await result).toMatchObject({ error: true, reply: expect.stringContaining("returned no answer") })
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ code: "EMPTY_RESPONSE" }))
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
  it("does not log, persist or emit provider secret-echo errors, or try another runtime", async () => {
    mocks.runAgentLoop.mockRejectedValueOnce(new Error("provider echo private-personal-key"))
    const { saveMessage, callbacks, result } = invoke()
    expect(await result).toMatchObject({ error: true, reply: "The selected inference provider failed" })
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ code: "UPSTREAM_ERROR" }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(JSON.stringify([saveMessage.mock.calls, mocks.logger.error.mock.calls, callbacks.onError.mock.calls]))
      .not.toContain("private-personal-key")
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})

describe("ChatService authenticated Python runtime", () => {
  const input = { sessionId: "s1", content: "hello", userId: "u1", provider: "anthropic", model: "custom-model" }
  const send = () => {
    const save = vi.fn().mockResolvedValue({ id: "assistant-1" })
    return { save, result: new ChatService().sendMessage(input, save) }
  }
  it("forwards the trusted actor and selected target with the configured internal token only", async () => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ session_id: "s1", reply: "Answer" })))
    const { save, result } = send()
    expect(await result).toMatchObject({ error: false, reply: "Answer" })
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith("http://agent.test/chat/send", expect.objectContaining({
      method: "POST", headers: { "Content-Type": "application/json", "x-internal-token": "fixture-internal-service" },
      body: JSON.stringify({ session_id: "s1", message: "hello", user_id: "u1", model: "custom-model", provider: "anthropic" }),
    }))
    expect(save).toHaveBeenNthCalledWith(2, MessageRole.ASSISTANT, "Answer", { error: false })
  })
  it("denies missing service configuration without unauthenticated dispatch", async () => {
    mocks.config.internalApiKey = ""
    const { result } = send()
    expect(await result).toMatchObject({ error: true, reply: expect.stringContaining("unavailable") })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.target).not.toHaveBeenCalled()
  })
  it.each(["MISSING_CREDENTIAL", "UNREADABLE_CREDENTIAL"])("preserves %s without retry, provider fallback or secret echo", async (code) => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ detail: { code, message: "private-provider-key" } }), { status: 502 }))
    const { save, result } = send()
    expect(await result).toMatchObject({ error: true, reply: expect.stringContaining(code === "MISSING_CREDENTIAL" ? "personal API key" : "cannot be read") })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([save.mock.calls, mocks.logger.error.mock.calls])).not.toContain("private-provider-key")
    expect(mocks.buildFacade).not.toHaveBeenCalled()
  })
  it.each([
    { session_id: "s1", reply: "" }, { session_id: "different", reply: "Answer" },
    { session_id: "s1", reply: "Answer", apiKey: "private-provider-key" },
  ])("rejects empty, mismatched or secret-bearing success responses", async (response) => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify(response)))
    const { save, result } = send()
    expect(await result).toMatchObject({ error: true })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([save.mock.calls, mocks.logger.error.mock.calls])).not.toContain("private-provider-key")
  })
  it("normalizes transport and unknown runtime errors before logging or persistence", async () => {
    mocks.fetch.mockRejectedValue(new Error("private-provider-key from transport"))
    const { save, result } = send()
    expect(await result).toMatchObject({ error: true, reply: "The selected inference provider failed" })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([save.mock.calls, mocks.logger.error.mock.calls])).not.toContain("private-provider-key")
  })
})
