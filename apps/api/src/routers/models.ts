import { z } from "zod"
import { router, protectedProcedure } from "../middleware/trpc"
import { logger } from "../infrastructure"
import { providerRegistry } from "@flowmind/provider-registry"
import { providerCredentials } from "../services/provider-credentials"
import { config } from "../lib/config"

const OLLAMA_BASE_URL = config.ollamaBaseUrl

interface OllamaModel {
  name: string
  modified_at: string
  size: number
  digest: string
  details?: {
    format: string
    family: string
    families: string[]
    parameter_size: string
    quantization_level: string
  }
}

interface OllamaTagsResponse {
  models: OllamaModel[]
}

async function ollamaFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${OLLAMA_BASE_URL}${path}`, {
    signal: AbortSignal.timeout(15000),
    ...init,
  })
  if (!res.ok) throw new Error(`Ollama API error ${res.status}: ${await res.text()}`)
  return res.json() as Promise<T>
}

export const modelsRouter = router({

  list: protectedProcedure.query(async () => {
    try {
      const data = await ollamaFetch<OllamaTagsResponse>("/api/tags")
      return (data.models ?? []).map((m) => ({
        id: m.name,
        name: m.name,
        providerId: "ollama",
        provider: "ollama",
        local: true,
        available: true,
        size: m.size,
        modified: m.modified_at,
        digest: m.digest,
        parameterSize: m.details?.parameter_size ?? "unknown",
        quantization: m.details?.quantization_level ?? "unknown",
        family: m.details?.family ?? "unknown",
      }))
    } catch {
      return []
    }
  }),

  getProviders: protectedProcedure.query(async ({ ctx }) => {
    const status = new Map((await providerCredentials.status(ctx.userId!)).map((row) => [row.providerId, row]))
    const providers = providerRegistry.getProviders().map((provider) => {
      const credential = status.get(provider.id)!
      return {
        id: provider.id,
        name: provider.name,
        available: ["personal", "operator"].includes(credential.source) &&
          ["text", "media"].includes(credential.executionSupport),
        modelCount: provider.models.length,
        ...credential,
      }
    })
    try {
      const data = await ollamaFetch<OllamaTagsResponse>("/api/tags")
      const ollama = providers.find((p) => p.id === "ollama")!
      ollama.available = (data.models?.length ?? 0) > 0
      ollama.modelCount = data.models?.length ?? 0
    } catch (err) {
      logger.debug({ error: err instanceof Error ? err.name : "ProbeError" }, "ollama availability probe failed")
    }
    return providers
  }),

  pullModel: protectedProcedure
    .input(z.object({ name: z.string() }))
    .mutation(async ({ input }) => {
      try {
        const res = await fetch(`${OLLAMA_BASE_URL}/api/pull`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: input.name, stream: true }),
          signal: AbortSignal.timeout(600000),
        })
        if (!res.ok) throw new Error(`Pull failed: ${res.statusText}`)
        if (!res.body) return { status: "success", name: input.name, progress: 100 }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let progress = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = decoder.decode(value, { stream: true })
          for (const line of chunk.split("\n")) {
            if (!line.trim()) continue
            try {
              const msg = JSON.parse(line)
              if (msg.total && msg.completed) progress = Math.round((msg.completed / msg.total) * 100)
            } catch (err) {
              // Ollama's pull stream interleaves non-JSON progress lines with model
              // events. One unparseable line must not abandon a pull that is otherwise
              // succeeding, so the line is skipped and the last known progress kept.
              logger.debug({ err, model: input.name }, "skipped unparseable line in ollama pull stream")
            }
          }
        }
        return { status: "success", name: input.name, progress }
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : "Pull failed")
      }
    }),

  deleteModel: protectedProcedure
    .input(z.object({ name: z.string() }))
    .mutation(async ({ input }) => {
      try {
        const res = await fetch(`${OLLAMA_BASE_URL}/api/delete`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: input.name }),
          signal: AbortSignal.timeout(10000),
        })
        if (!res.ok) throw new Error(`Delete failed: ${res.statusText}`)
        return { success: true }
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : "Delete failed")
      }
    }),

  searchModels: protectedProcedure
    .input(z.object({ query: z.string().default("") }))
    .query(async ({ input }) => {
      try {
        const data = await ollamaFetch<OllamaTagsResponse>("/api/tags")
        const models = data.models ?? []
        if (!input.query) return models.map((m) => ({ name: m.name, size: m.size }))
        const q = input.query.toLowerCase()
        return models
          .filter((m) => m.name.toLowerCase().includes(q))
          .map((m) => ({ name: m.name, size: m.size }))
      } catch {
        return []
      }
    }),

  getRuntimeHealth: protectedProcedure.query(async () => {
    try {
      const res = await fetch(OLLAMA_BASE_URL, { signal: AbortSignal.timeout(3000) })
      return { online: res.ok, status: res.ok ? "ok" : "error" }
    } catch {
      return { online: false, status: "unreachable" }
    }
  }),
})
