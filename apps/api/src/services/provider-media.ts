import { InferenceProviderError, safeInferenceFailure } from "@flowmind/llm-router"
import type { MediaProvider } from "@flowmind/pipeline-engine"
import { z } from "zod"
import { providerCredentials, type ProviderCredentialService } from "./provider-credentials"

const imageModel = "black-forest-labs/FLUX.1-dev"
const audioModel = "openai/whisper-large-v3"
const maxResponseBytes = 32 * 1024 * 1024
const transcriptSchema = z.object({ text: z.string().max(100_000).refine((text) => text.trim().length > 0) })
const imageFormats = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" } as const

async function readMediaResponse(response: Response): Promise<Uint8Array> {
  if (!response.ok) {
    try { await response.body?.cancel() } catch {}
    throw new InferenceProviderError("UPSTREAM_ERROR", response.status)
  }
  if (!response.body) throw new InferenceProviderError("EMPTY_RESPONSE")
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxResponseBytes) throw new InferenceProviderError("UPSTREAM_ERROR")
      chunks.push(value)
    }
  } finally {
    try { await reader.cancel() } catch {}
    reader.releaseLock()
  }
  if (!length) throw new InferenceProviderError("EMPTY_RESPONSE")
  return Buffer.concat(chunks, length)
}

export function buildMediaProvider(
  userId: string,
  credentials: Pick<ProviderCredentialService, "resolve"> = providerCredentials,
): MediaProvider {
  const authorization = async () => {
    const credential = await credentials.resolve(userId, "huggingface-inference")
    if (credential.source === "local") throw new InferenceProviderError("PROVIDER_UNAVAILABLE")
    return `Bearer ${credential.apiKey}`
  }
  return {
    async generateImage(prompt, model) {
      try {
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 100_000) throw new InferenceProviderError("INVALID_REQUEST")
        if (model !== undefined && model !== imageModel && model !== "FLUX.1-dev") throw new InferenceProviderError("MODEL_UNAVAILABLE")
        const response = await fetch(`https://api-inference.huggingface.co/models/${imageModel}`, {
          method: "POST",
          headers: { Authorization: await authorization(), "Content-Type": "application/json" },
          body: JSON.stringify({ inputs: prompt }),
          signal: AbortSignal.timeout(30_000),
        })
        const bytes = await readMediaResponse(response)
        const mime = response.headers.get("content-type")?.split(";")[0]?.trim()
        const parsedFormat = z.enum(["image/png", "image/jpeg", "image/webp"]).safeParse(mime)
        if (!parsedFormat.success) throw new InferenceProviderError("UPSTREAM_ERROR")
        return { url: `data:${parsedFormat.data};base64,${Buffer.from(bytes).toString("base64")}`, format: imageFormats[parsedFormat.data] }
      } catch (error) { throw safeInferenceFailure(error) }
    },
    async transcribeAudio(audio) {
      try {
        if (!audio.length || audio.length > 25 * 1024 * 1024) throw new InferenceProviderError("INVALID_REQUEST")
        const response = await fetch(`https://api-inference.huggingface.co/models/${audioModel}`, {
          method: "POST",
          headers: { Authorization: await authorization(), "Content-Type": "audio/*" },
          body: new Uint8Array(audio),
          signal: AbortSignal.timeout(60_000),
        })
        const bytes = await readMediaResponse(response)
        const data: unknown = JSON.parse(new TextDecoder().decode(bytes))
        if (data && typeof data === "object" && "error" in data) throw new InferenceProviderError("UPSTREAM_ERROR")
        const parsed = transcriptSchema.safeParse(data)
        if (!parsed.success) throw new InferenceProviderError("EMPTY_RESPONSE")
        return parsed.data.text
      } catch (error) { throw safeInferenceFailure(error) }
    },
  }
}
