import { InferenceProviderError, safeInferenceError } from "../errors"
import type { CompletionResult, ProviderFacade } from "../types"

export async function requireSuccessfulResponse(response: Response): Promise<void> {
  if (response.ok) return
  try { await response.body?.cancel() } catch {}
  throw new InferenceProviderError("UPSTREAM_ERROR", response.status)
}

export function parseProviderData<T>(text: string): T {
  try {
    const data: unknown = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data) || "error" in data ||
      ("type" in data && data.type === "error")) throw new InferenceProviderError("UPSTREAM_ERROR")
    return data as T
  } catch (error) {
    throw safeInferenceError(error)
  }
}

export async function readProviderData<T>(response: Response): Promise<T> {
  await requireSuccessfulResponse(response)
  return parseProviderData<T>(await response.text())
}

export async function* providerLines(response: Response, signal?: AbortSignal): AsyncGenerator<string> {
  await requireSuccessfulResponse(response)
  const reader = response.body?.getReader()
  if (!reader) throw new InferenceProviderError("UPSTREAM_ERROR")
  const decoder = new TextDecoder()
  let buffer = ""
  let cancelled = false
  const cancel = async () => {
    if (cancelled) return
    cancelled = true
    try { await reader.cancel() } catch {}
  }
  const abort = () => { void cancel() }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        signal?.throwIfAborted()
        yield line.replace(/\r$/, "")
      }
      if (done) {
        if (buffer) yield buffer.replace(/\r$/, "")
        break
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort)
    await cancel()
    reader.releaseLock()
  }
}

export async function* providerEvents(response: Response, signal?: AbortSignal): AsyncGenerator<string> {
  let data: string[] = []
  for await (const line of providerLines(response, signal)) {
    if (!line) {
      if (data.length) yield data.join("\n")
      data = []
      continue
    }
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
  }
  if (data.length) yield data.join("\n")
}

function requireAnswer(result: CompletionResult): CompletionResult {
  const content = result.message.content
  const text = typeof content === "string" ? content : content.filter((block) => block.type === "text").map((block) => block.text).join("")
  const calls = result.message.tool_calls
  if (calls?.length && calls.some((call) => !call.id || !call.function.name || typeof call.function.arguments !== "string")) {
    throw new InferenceProviderError("UPSTREAM_ERROR")
  }
  if (!text.trim() && !calls?.length) throw new InferenceProviderError("EMPTY_RESPONSE")
  return result
}

export function protectProvider(provider: ProviderFacade): ProviderFacade {
  return {
    id: provider.id,
    baseUrl: provider.baseUrl,
    async complete(req) {
      try { return requireAnswer(await provider.complete(req)) } catch (error) { throw safeInferenceError(error) }
    },
    async stream(req, callbacks) {
      try {
        const result = requireAnswer(await provider.stream(req, { onChunk: callbacks.onChunk }))
        callbacks.onDone?.(result)
        return result
      } catch (error) {
        const safe = safeInferenceError(error)
        try { callbacks.onError?.(safe) } catch {}
        throw safe
      }
    },
  }
}
