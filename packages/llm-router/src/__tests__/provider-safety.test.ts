import { afterEach, describe, expect, it, vi } from "vitest"
import { createOpenAIProvider } from "../providers/openai"
import { createAnthropicProvider } from "../providers/anthropic"
import { createGoogleProvider } from "../providers/google"
import { createOllamaProvider } from "../providers/ollama"
import type { CompletionRequest, ProviderFacade } from "../types"

const key = "fixture-secret-never-echo"
const usage = { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }
const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\r\n` : ""}data: ${JSON.stringify(data)}\r\n\r\n`

interface ProviderCase {
  id: string
  create: () => ProviderFacade
  header?: string
  complete: (content: string) => unknown
  content: (content: string) => string
  finish: string
  error: string
}

const cases: ProviderCase[] = [
  {
    id: "openai", create: () => createOpenAIProvider({ apiKey: key }), header: "authorization",
    complete: (content) => ({ model: "custom-model", choices: [{ message: { content }, finish_reason: "stop" }], usage }),
    content: (content) => sse({ model: "custom-model", choices: [{ index: 0, delta: { content }, finish_reason: null }] }),
    finish: sse({ model: "custom-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\r\n\r\n",
    error: sse({ error: { message: key } }),
  },
  {
    id: "anthropic", create: () => createAnthropicProvider(key), header: "x-api-key",
    complete: (content) => ({ model: "custom-model", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } }),
    content: (content) => sse({ type: "message_start", message: { model: "custom-model", usage: { input_tokens: 3, output_tokens: 0 } } }, "message_start") +
      sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: content } }, "content_block_delta"),
    finish: sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }, "message_delta") + sse({ type: "message_stop" }, "message_stop"),
    error: sse({ type: "error", error: { message: key } }, "error"),
  },
  {
    id: "google", create: () => createGoogleProvider(key), header: "x-goog-api-key",
    complete: (content) => ({ candidates: [{ content: { parts: [{ text: content }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } }),
    content: (content) => sse({ candidates: [{ content: { parts: [{ text: content }] } }] }),
    finish: sse({ candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } }),
    error: sse({ error: { message: key } }),
  },
  {
    id: "ollama", create: () => createOllamaProvider("http://owned-local:11434"),
    complete: (content) => ({ model: "custom-model", message: { content }, done: true, prompt_eval_count: 3, eval_count: 4 }),
    content: (content) => JSON.stringify({ model: "custom-model", message: { content }, done: false }) + "\n",
    finish: JSON.stringify({ model: "custom-model", done: true, prompt_eval_count: 3, eval_count: 4 }),
    error: JSON.stringify({ error: key }) + "\n",
  },
]

function request(id: string): CompletionRequest {
  return { provider: id, model: "custom-model", messages: [{ role: "user", content: "hello" }] }
}

function streamedResponse(text: string, close = true) {
  const cancel = vi.fn()
  const bytes = new TextEncoder().encode(text)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
      if (close) controller.close()
    },
    cancel,
  })
  const response = new Response(stream)
  const reader = stream.getReader()
  const cancelReader = vi.spyOn(reader, "cancel")
  const release = vi.spyOn(reader, "releaseLock")
  vi.spyOn(stream, "getReader").mockReturnValue(reader)
  return { response, stream, reader, cancel, cancelReader, release }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe.each(cases)("$id provider safety", (provider) => {
  it("cancels an open response reader when the caller aborts after a partial chunk", async () => {
    const controller = new AbortController()
    const fixture = streamedResponse(provider.content("partial"), false)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    const onError = vi.fn(), onDone = vi.fn()
    const operation = provider.create().stream({ ...request(provider.id), signal: controller.signal }, {
      onChunk: () => controller.abort(new Error(key)), onError, onDone,
    })
    await expect(operation).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0].message).not.toContain(key)
    expect(fixture.cancelReader).toHaveBeenCalledTimes(1)
    expect(fixture.release).toHaveBeenCalledTimes(1)
    expect(fixture.stream.locked).toBe(false)
  })

  it.each(["complete", "stream"] as const)("propagates cancellation to the %s transport without leaking abort reasons", async (method) => {
    const controller = new AbortController()
    let receivedSignal: AbortSignal | null | undefined
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      receivedSignal = init.signal
      await new Promise<void>((resolve) => init.signal!.addEventListener("abort", () => resolve(), { once: true }))
      throw new Error(key)
    })
    vi.stubGlobal("fetch", fetch)
    const onError = vi.fn(), onDone = vi.fn()
    const facade = provider.create()
    const req = { ...request(provider.id), signal: controller.signal }
    const operation = method === "complete" ? facade.complete(req) : facade.stream(req, { onError, onDone })
    controller.abort(new Error(key))
    await expect(operation).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(receivedSignal?.aborted).toBe(true)
    expect(onDone).not.toHaveBeenCalled()
    if (method === "stream") {
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0]?.[0].message).not.toContain(key)
    }
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("uses only the selected header and never includes the key in its URL/body", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(provider.complete("héllo"))))
    vi.stubGlobal("fetch", fetch)
    const result = await provider.create().complete(request(provider.id))
    expect(result).toMatchObject({ message: { content: "héllo" }, provider: provider.id, usage })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).not.toContain(key)
    expect(init.body).not.toContain(key)
    const headers = new Headers(init.headers)
    if (provider.header) expect(headers.get(provider.header)).toBe(provider.header === "authorization" ? `Bearer ${key}` : key)
    else expect([...headers.keys()]).toEqual(["content-type"])
    if (provider.id === "google") expect(new URL(url).search).toBe("")
  })

  it("handles fragmented UTF-8/CRLF frames, usage and an EOF without a trailing newline", async () => {
    const fixture = streamedResponse(provider.content("héllo") + provider.finish.trimEnd())
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    const onChunk = vi.fn(), onDone = vi.fn(), onError = vi.fn()
    const result = await provider.create().stream(request(provider.id), { onChunk, onDone, onError })
    expect(result).toMatchObject({ message: { content: "héllo" }, usage, provider: provider.id })
    expect(onChunk.mock.calls.map(([chunk]) => chunk.delta.content ?? "").join("")).toBe("héllo")
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith(result)
    expect(onError).not.toHaveBeenCalled()
    expect(fixture.cancelReader).toHaveBeenCalledTimes(1)
    expect(fixture.release).toHaveBeenCalledTimes(1)
    expect(fixture.stream.locked).toBe(false)
  })

  it.each(["complete", "stream"] as const)("drops %s HTTP error bodies while retaining a safe status", async (method) => {
    const response = new Response(key, { status: 401 })
    const text = vi.spyOn(response, "text"), cancel = vi.spyOn(response.body!, "cancel")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
    const onError = vi.fn(), onDone = vi.fn()
    const facade = provider.create()
    const operation = method === "complete" ? facade.complete(request(provider.id)) : facade.stream(request(provider.id), { onError, onDone })
    const error: unknown = await operation.catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", status: 401, message: "The selected inference provider failed" })
    expect(String(error)).not.toContain(key)
    expect(error).not.toHaveProperty("cause")
    expect(text).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(method === "stream" ? 1 : 0)
    expect(onDone).not.toHaveBeenCalled()
  })

  it("closes the reader at a terminal frame without waiting for the peer to close", async () => {
    const fixture = streamedResponse(provider.content("done") + provider.finish + "\n", false)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    expect((await provider.create().stream(request(provider.id), {})).message.content).toBe("done")
    expect(fixture.cancel).toHaveBeenCalledTimes(1)
    expect(fixture.stream.locked).toBe(false)
  })

  it.each(["complete", "stream"] as const)("sanitizes %s transport exceptions including credential-bearing URLs", async (method) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(`https://upstream/?key=${key}`)))
    const onError = vi.fn(), onDone = vi.fn(), facade = provider.create()
    const operation = method === "complete" ? facade.complete(request(provider.id)) : facade.stream(request(provider.id), { onError, onDone })
    await expect(operation).rejects.toMatchObject({ code: "UPSTREAM_ERROR", message: "The selected inference provider failed" })
    expect(JSON.stringify(onError.mock.calls)).not.toContain(key)
    expect(onError).toHaveBeenCalledTimes(method === "stream" ? 1 : 0)
    expect(onDone).not.toHaveBeenCalled()
  })

  it("terminates on upstream error frames and cancels/releases the reader", async () => {
    const fixture = streamedResponse(provider.content("partial") + provider.error, false)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    const onError = vi.fn(), onDone = vi.fn()
    await expect(provider.create().stream(request(provider.id), { onError, onDone }))
      .rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(JSON.stringify(onError.mock.calls)).not.toContain(key)
    expect(fixture.cancel).toHaveBeenCalledTimes(1)
    expect(fixture.release).toHaveBeenCalledTimes(1)
    expect(fixture.stream.locked).toBe(false)
  })

  it("rejects truncated streams instead of reporting partial output as success", async () => {
    const fixture = streamedResponse(provider.content("partial"))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    const onError = vi.fn(), onDone = vi.fn()
    await expect(provider.create().stream(request(provider.id), { onError, onDone })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(fixture.stream.locked).toBe(false)
  })

  it("rejects malformed JSON without echoing its contents", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(`malformed ${key}`)))
    await expect(provider.create().complete(request(provider.id))).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
  })

  it.each(["complete", "stream"] as const)("rejects an empty %s result without a successful done callback", async (method) => {
    const response = method === "complete" ? new Response(JSON.stringify(provider.complete(""))) : streamedResponse(provider.content("") + provider.finish).response
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
    const facade = provider.create(), onError = vi.fn(), onDone = vi.fn()
    const operation = method === "complete" ? facade.complete(request(provider.id)) : facade.stream(request(provider.id), { onError, onDone })
    await expect(operation).rejects.toMatchObject({ code: "EMPTY_RESPONSE" })
    expect(onError).toHaveBeenCalledTimes(method === "stream" ? 1 : 0)
    expect(onDone).not.toHaveBeenCalled()
  })

  it("does not swallow a chunk consumer failure or leak its error", async () => {
    const fixture = streamedResponse(provider.content("partial") + provider.finish, false)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fixture.response))
    const onError = vi.fn(), onDone = vi.fn()
    await expect(provider.create().stream(request(provider.id), {
      onChunk: () => { throw new Error(key) }, onError, onDone,
    })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(fixture.cancel).toHaveBeenCalledTimes(1)
    expect(fixture.stream.locked).toBe(false)
  })
})

describe("provider tool and URL boundaries", () => {
  it("accumulates indexed OpenAI tool argument fragments without replacing earlier bytes", async () => {
    const events = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tool-1", function: { name: "change_key", arguments: '{"mode":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"rotate"}' } }] }, finish_reason: "tool_calls" }] },
    ].map((event) => sse(event)).join("")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(streamedResponse(events).response))
    const result = await createOpenAIProvider({ apiKey: key }).stream(request("openai"), {})
    expect(result.message.tool_calls).toEqual([{ id: "tool-1", type: "function", function: { name: "change_key", arguments: '{"mode":"rotate"}' } }])
  })

  it("accumulates Anthropic delta arguments and input/output usage separately", async () => {
    const events = [
      { type: "message_start", message: { model: "custom-model", usage: { input_tokens: 3 } } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "change_key" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"mode":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"rotate"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ].map((event) => sse(event, event.type)).join("")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(streamedResponse(events).response))
    const result = await createAnthropicProvider(key).stream(request("anthropic"), {})
    expect(result.message.tool_calls).toEqual([{ id: "tool-1", type: "function", function: { name: "change_key", arguments: '{"mode":"rotate"}' } }])
    expect(result.usage).toEqual(usage)
  })

  it("encodes custom Google model paths and authenticates complete/stream exclusively by header", async () => {
    const google = cases.find((provider) => provider.id === "google")!
    const fetch = vi.fn(async (url: string, _init: RequestInit) =>
      url.includes("streamGenerateContent") ? streamedResponse(google.content("ok") + google.finish).response : new Response(JSON.stringify(google.complete("ok"))))
    vi.stubGlobal("fetch", fetch)
    const facade = createGoogleProvider(key), req = { ...request("google"), model: "custom/path?key=other&x=1" }
    await facade.complete(req)
    await facade.stream(req, {})
    expect(fetch.mock.calls.map(([url]) => new URL(url).search)).toEqual(["", "?alt=sse"])
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toContain(encodeURIComponent(req.model))
      expect(url).not.toContain(key)
      expect(new Headers(init.headers).get("x-goog-api-key")).toBe(key)
    }
  })
})
