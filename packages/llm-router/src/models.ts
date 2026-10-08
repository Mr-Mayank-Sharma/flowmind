const PREFERRED_LOCAL_MODELS = ["llama3.1", "llama3.2", "qwen2.5", "qwen2.5-coder", "llama3", "mistral", "gemma2"]

const CACHE_TTL_MS = 30_000

const modelCache = new Map<string, { timestamp: number; models: string[] }>()

export async function getInstalledOllamaModels(baseUrl?: string): Promise<string[]> {
  const ollamaBase = (baseUrl || process.env.OLLAMA_BASE_URL || process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, "")
  const cached = modelCache.get(ollamaBase)
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return [...cached.models]
  }

  try {
    const res = await fetch(`${ollamaBase}/api/tags`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return []
    const data = (await res.json()) as { models?: Array<{ name: string }> }
    const models = (data.models ?? []).map((m) => m.name)
    modelCache.set(ollamaBase, { timestamp: Date.now(), models })
    return [...models]
  } catch {
    return []
  }
}

export function clearOllamaModelCache(): void {
  modelCache.clear()
}

export async function resolveDefaultOllamaModel(requested?: string, baseUrl?: string): Promise<string | null> {
  const installed = await getInstalledOllamaModels(baseUrl)
  if (installed.length === 0) return null

  if (requested) {
    const exact = installed.find((m) => m === requested || m.startsWith(`${requested}:`))
    if (exact) return exact
    return null
  }

  for (const preferred of PREFERRED_LOCAL_MODELS) {
    const match = installed.find((m) => m === preferred || m.startsWith(`${preferred}:`))
    if (match) return match
  }
  return installed[0] ?? null
}
