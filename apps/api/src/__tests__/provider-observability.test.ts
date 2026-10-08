import { afterEach, describe, expect, it, vi } from "vitest"
import pino from "pino"
import { NodeClient, Scope, defaultStackParser } from "@sentry/node"
import {
  createAnthropicProvider, createGoogleProvider, createOllamaProvider, createOpenAIProvider,
  InferenceProviderError, type CompletionRequest, type ProviderFacade,
} from "@flowmind/llm-router"
import { buildLoggerOptions } from "../lib/log-redaction"
import { logSink } from "./helpers/log-sink"

const providers: { id: string; create: (key: string) => ProviderFacade }[] = [
  { id: "openai", create: (apiKey) => createOpenAIProvider({ apiKey }) },
  { id: "anthropic", create: createAnthropicProvider },
  { id: "google", create: createGoogleProvider },
  { id: "ollama", create: () => createOllamaProvider("http://127.0.0.1:51434") },
]

afterEach(() => { vi.unstubAllGlobals() })

describe.each(providers)("$id inference observability", ({ id, create }) => {
  it.each([401, 500])("keeps echoed credentials out of actual Pino and offline Sentry payloads after HTTP %s", async (status) => {
    const secret = `observability-fixture-${id}-${status}-never-echo`
    const request: CompletionRequest = { provider: id, model: "fixture-model", messages: [{ role: "user", content: "hello" }] }
    const sink = logSink()
    const logger = pino({ ...buildLoggerOptions(), level: "info" }, sink.stream)
    const envelopes: string[] = []
    const client = new NodeClient({
      dsn: "https://0123456789abcdef0123456789abcdef@sentry.invalid/1", integrations: [], stackParser: defaultStackParser,
      transport: () => ({
        send: (envelope) => { envelopes.push(JSON.stringify(envelope)); return Promise.resolve({ statusCode: 200 }) },
        flush: () => Promise.resolve(true),
      }),
    })
    const scope = new Scope()
    scope.setClient(client)
    client.init()
    try {
      for (const method of ["complete", "stream"] as const) {
        vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          expect(String(url)).not.toContain(secret)
          if (id === "openai") expect(headers.get("authorization")).toBe(`Bearer ${secret}`)
          else if (id === "anthropic") expect(headers.get("x-api-key")).toBe(secret)
          else if (id === "google") expect(headers.get("x-goog-api-key")).toBe(secret)
          else expect(headers.has("authorization")).toBe(false)
          return new Response(`Upstream echoed ${secret} https://provider.invalid/?key=${secret}`, { status })
        }))
        let failure: unknown
        try {
          if (method === "complete") await create(secret).complete(request)
          else await create(secret).stream(request, {})
        } catch (error) { failure = error }
        expect(failure).toBeInstanceOf(InferenceProviderError)
        if (!(failure instanceof InferenceProviderError)) throw new Error("Expected safe inference failure")
        expect(failure.code).toBe("UPSTREAM_ERROR")
        expect(failure.status).toBe(status)
        expect(failure.cause).toBeUndefined()
        logger.error({ err: failure, provider: id, method, code: failure.code, status: failure.status }, "Inference failed")
        scope.setExtra("inferenceCode", failure.code)
        scope.setExtra("upstreamStatus", failure.status)
        scope.captureException(failure)
      }
      expect(await client.flush(1000)).toBe(true)
      expect(sink.lines).toHaveLength(2)
      expect(envelopes.length).toBeGreaterThanOrEqual(2)
      for (const output of [sink.lines.join(""), envelopes.join("")]) {
        expect(output).not.toContain(secret)
        expect(output).not.toContain("provider.invalid")
        expect(output).toContain("UPSTREAM_ERROR")
        expect(output).toContain(String(status))
      }
    } finally { await client.close(1000) }
  })
})
