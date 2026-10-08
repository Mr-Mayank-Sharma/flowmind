import {
  LLMEngine, getInstalledOllamaModels, resolveDefaultOllamaModel,
  InferenceProviderError, safeInferenceFailure,
  type CompletionRequest, type Message, type ProviderFacade,
} from "@flowmind/llm-router"
import { getProviderExecutionSupport, providerRegistry } from "@flowmind/provider-registry"
import type { LLMProvider, PipelineGraph, PipelineNode } from "@flowmind/pipeline-engine"
import { z } from "zod"
import { config } from "./config"
import { buildLLMConfig } from "./llm-keys"
import { ProviderCredentialError, providerIdSchema } from "../services/provider-credentials"

export const inferenceModelSchema = z.string().max(256).refine((value) => !/\p{Cc}/u.test(value))
  .transform((value) => value.trim()).pipe(z.string().min(1))
const targetSchema = z.object({ model: inferenceModelSchema.optional(), provider: providerIdSchema.optional() })
const roleSchema = z.enum(["user", "assistant", "system", "tool"])

export interface InferenceTarget { provider: string; model: string }

export function publicInferenceError(error: unknown): ProviderCredentialError | InferenceProviderError {
  return safeInferenceFailure(error)
}

function requireTextProvider(provider: string): void {
  const support = getProviderExecutionSupport(provider)
  if (!providerRegistry.getProvider(provider) || (support !== "text" && support !== "local")) {
    throw new InferenceProviderError("PROVIDER_UNAVAILABLE")
  }
}

async function resolveLocalModel(model?: string): Promise<string> {
  if (!model) {
    const installed = await resolveDefaultOllamaModel(undefined, config.ollamaBaseUrl)
    if (!installed) throw new InferenceProviderError("MODEL_UNAVAILABLE")
    return installed
  }
  const installed = await getInstalledOllamaModels(config.ollamaBaseUrl)
  if (installed.includes(model)) return model
  if (!model.includes(":")) {
    const canonical = `${model}:latest`
    if (installed.includes(canonical)) return canonical
  }
  throw new InferenceProviderError("MODEL_UNAVAILABLE")
}

export async function resolveInferenceTarget(input: { model?: string; provider?: string }): Promise<InferenceTarget> {
  const parsed = targetSchema.safeParse(input)
  if (!parsed.success) throw new InferenceProviderError("INVALID_REQUEST")
  const { model, provider } = parsed.data
  if (provider) {
    requireTextProvider(provider)
    if (provider === "ollama") return { provider, model: await resolveLocalModel(model) }
    if (!model) throw new InferenceProviderError("MODEL_REQUIRED")
    return { provider, model }
  }
  if (!model) return { provider: "ollama", model: await resolveLocalModel() }
  const candidates = new Map<string, string>()
  for (const entry of providerRegistry.getModels()) {
    if (entry.id === model) candidates.set(entry.providerId, model)
  }
  const local = await getInstalledOllamaModels(config.ollamaBaseUrl)
  if (local.includes(model)) candidates.set("ollama", model)
  else if (!model.includes(":") && local.includes(`${model}:latest`)) candidates.set("ollama", `${model}:latest`)
  if (candidates.size > 1) throw new InferenceProviderError("AMBIGUOUS_MODEL")
  const candidate = candidates.entries().next().value
  if (!candidate) throw new InferenceProviderError("MODEL_UNAVAILABLE")
  requireTextProvider(candidate[0])
  return { provider: candidate[0], model: candidate[1] }
}

function validateRequest(req: CompletionRequest): void {
  if (req.messages.length > 100 || req.messages.some((message) => !roleSchema.safeParse(message.role).success)) {
    throw new InferenceProviderError("INVALID_REQUEST")
  }
  if (req.temperature !== undefined && (!Number.isFinite(req.temperature) || req.temperature < 0 || req.temperature > 2)) {
    throw new InferenceProviderError("INVALID_REQUEST")
  }
  if (req.maxTokens !== undefined && (!Number.isInteger(req.maxTokens) || req.maxTokens < 1 || req.maxTokens > 32768)) {
    throw new InferenceProviderError("INVALID_REQUEST")
  }
}

export function buildOwnerProviderFacade(userId: string, boundTarget?: InferenceTarget): ProviderFacade {
  const selectedTarget = boundTarget ? { provider: boundTarget.provider, model: boundTarget.model } : undefined
  const dispatch = async (req: CompletionRequest) => {
    req.signal?.throwIfAborted()
    validateRequest(req)
    if (selectedTarget && ((req.provider && req.provider !== selectedTarget.provider) || (req.model && req.model !== selectedTarget.model))) {
      throw new InferenceProviderError("INVALID_REQUEST")
    }
    const target = await resolveInferenceTarget(selectedTarget ?? req)
    const engine = new LLMEngine(await buildLLMConfig(userId, target.provider))
    req.signal?.throwIfAborted()
    return { engine, request: { ...req, ...target } }
  }
  return {
    id: selectedTarget?.provider ?? "owner-scoped",
    baseUrl: "",
    async complete(req) {
      try {
        const { engine, request } = await dispatch(req)
        return await engine.complete(request)
      } catch (error) {
        throw publicInferenceError(error)
      }
    },
    async stream(req, callbacks) {
      let errorReported = false
      const reportError = (error: unknown) => {
        if (errorReported) return
        errorReported = true
        try { callbacks.onError?.(publicInferenceError(error)) } catch {}
      }
      try {
        const { engine, request } = await dispatch(req)
        return await engine.stream(request, { ...callbacks, onError: reportError })
      } catch (error) {
        const safe = publicInferenceError(error)
        reportError(safe)
        throw safe
      }
    },
  }
}

export function buildLLMProvider(userId: string): LLMProvider {
  const facade = buildOwnerProviderFacade(userId)
  return {
    complete: async (req) => {
      const messages: Message[] = req.messages.map((message) => {
        const role = roleSchema.safeParse(message.role)
        if (!role.success) throw new InferenceProviderError("INVALID_REQUEST")
        return { role: role.data, content: message.content }
      })
      const result = await facade.complete({
        ...req,
        messages,
        maxTokens: req.maxTokens ?? 500,
      })
      const content = typeof result.message.content === "string" ? result.message.content :
        result.message.content.filter((block) => block.type === "text").map((block) => block.text).join("")
      if (!content.trim()) throw new InferenceProviderError("EMPTY_RESPONSE")
      return { content, model: result.model, provider: result.provider }
    },
  }
}

export function normalizeGraph(graph: any): PipelineGraph {
  if (!graph || !graph.nodes) return { nodes: [], edges: [] }
  return {
    nodes: (graph.nodes as any[]).map((n: any) => ({
      id: n.id,
      type: n.engineType ?? n.type,
      label: n.label ?? "",
      position: n.position ?? { x: 0, y: 0 },
      config: n.config ?? {},
      continueOnFail: n.continueOnFail,
      retryOnFail: n.retryOnFail,
      maxRetries: n.maxRetries,
      disabled: n.disabled,
    } as PipelineNode)),
    edges: (graph.edges || []).map((e: any) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
    })),
  }
}
