import { type LLMConfig } from "@flowmind/llm-router"
import { config } from "./config"
import { providerCredentials, ProviderCredentialError } from "../services/provider-credentials"

const LLM_PROVIDER_KEY_FIELDS = [
  ["openai", "openaiKey"],
  ["anthropic", "anthropicKey"],
  ["google", "googleKey"],
  ["groq", "groqKey"],
  ["deepseek", "deepseekKey"],
  ["openrouter", "openrouterKey"],
  ["together", "togetherKey"],
  ["mistral", "mistralKey"],
  ["perplexity", "perplexityKey"],
  ["deepinfra", "deepinfraKey"],
  ["cerebras", "cerebrasKey"],
  ["xai", "xaiKey"],
  ["cohere", "cohereKey"],
  ["cloudflare", "cloudflareKey"],
  ["venice-ai", "veniceAIKey"],
  ["alibaba", "alibabaKey"],
] as const satisfies ReadonlyArray<readonly [providerId: string, field: keyof LLMConfig]>

export async function buildLLMConfig(userId: string, providerId: string): Promise<LLMConfig> {
  const credential = await providerCredentials.resolve(userId, providerId)
  if (credential.source === "local") return { ollamaBaseUrl: config.ollamaBaseUrl }
  const field = LLM_PROVIDER_KEY_FIELDS.find(([id]) => id === providerId)?.[1]
  if (!field) throw new ProviderCredentialError("UNSUPPORTED_PROVIDER")
  return { [field]: credential.apiKey }
}
