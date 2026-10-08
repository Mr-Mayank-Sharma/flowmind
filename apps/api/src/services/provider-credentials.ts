import { prisma } from "@flowmind/db"
import { ProviderCredentialError } from "@flowmind/llm-router"
import {
  getProviderExecutionSupport,
  providerRegistry,
  type ProviderExecutionSupport,
} from "@flowmind/provider-registry"
import { z } from "zod"
import { config } from "../lib/config"
import { decrypt, encrypt } from "../lib/crypto"

const hasNoControlCharacters = (value: string) => !/\p{Cc}/u.test(value)

export const providerIdSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/)
export const providerApiKeySchema = z.string().max(4096)
  .refine(hasNoControlCharacters, "API keys cannot contain control characters")
  .transform((value) => value.trim())
  .pipe(z.string().min(1, "API key is required"))
export const providerKeyInputSchema = z.object({
  providerId: providerIdSchema,
  apiKey: providerApiKeySchema,
}).strict()

const ownerIdSchema = z.string().min(1).max(128).refine(hasNoControlCharacters)

export { ProviderCredentialError } from "@flowmind/llm-router"
export type { ProviderCredentialErrorCode } from "@flowmind/llm-router"

export interface ProviderCredentialStatus {
  providerId: string
  personalState: "missing" | "configured" | "unreadable"
  source: "personal" | "operator" | "local" | "none"
  executionSupport: ProviderExecutionSupport
  hasKey: boolean
  operatorFallbackEnabled: boolean
}

interface CredentialIdentity {
  userId: string
  provider: string
}

interface CredentialStore {
  findUnique(input: {
    where: { userId_provider: CredentialIdentity }
    select: { encryptedValue: true }
  }): Promise<{ encryptedValue: string } | null>
  findMany(input: {
    where: { userId: string; provider: { in: string[] } }
    select: { provider: true; encryptedValue: true }
  }): Promise<Array<{ provider: string; encryptedValue: string }>>
  upsert(input: {
    where: { userId_provider: CredentialIdentity }
    create: CredentialIdentity & { encryptedValue: string }
    update: { encryptedValue: string }
  }): Promise<unknown>
  deleteMany(input: { where: CredentialIdentity }): Promise<{ count: number }>
}

export interface ProviderCredentialPolicy {
  allowOperatorFallback: boolean
  operatorKeys: Readonly<Partial<Record<string, string>>>
}

export type ResolvedProviderCredential =
  | { providerId: string; source: "personal" | "operator"; apiKey: string }
  | { providerId: "ollama"; source: "local" }

function requireOwner(userId: string): string {
  const result = ownerIdSchema.safeParse(userId)
  if (!result.success || !result.data.trim()) throw new ProviderCredentialError("INVALID_OWNER")
  return result.data
}

function requireProvider(providerId: string) {
  if (!providerIdSchema.safeParse(providerId).success) throw new ProviderCredentialError("UNKNOWN_PROVIDER")
  const provider = providerRegistry.getProvider(providerId)
  if (!provider) throw new ProviderCredentialError("UNKNOWN_PROVIDER")
  return provider
}

function requireApiKeyProvider(providerId: string) {
  const provider = requireProvider(providerId)
  if (provider.authType !== "api_key") throw new ProviderCredentialError("NOT_API_KEY_PROVIDER")
  return provider
}

function readPersonalKey(encryptedValue: string): string {
  try {
    const parsed = providerApiKeySchema.safeParse(decrypt(encryptedValue))
    if (parsed.success) return parsed.data
  } catch {
    throw new ProviderCredentialError("UNREADABLE_CREDENTIAL")
  }
  throw new ProviderCredentialError("UNREADABLE_CREDENTIAL")
}

export class ProviderCredentialService {
  constructor(
    private readonly store: CredentialStore,
    private readonly policy: () => ProviderCredentialPolicy,
  ) {}

  async save(userId: string, providerId: string, apiKey: string): Promise<void> {
    const owner = requireOwner(userId)
    requireApiKeyProvider(providerId)
    const parsed = providerApiKeySchema.safeParse(apiKey)
    if (!parsed.success) throw new ProviderCredentialError("INVALID_CREDENTIAL")
    try {
      const encryptedValue = encrypt(parsed.data)
      await this.store.upsert({
        where: { userId_provider: { userId: owner, provider: providerId } },
        create: { userId: owner, provider: providerId, encryptedValue },
        update: { encryptedValue },
      })
    } catch {
      throw new ProviderCredentialError("CREDENTIAL_STORAGE_UNAVAILABLE")
    }
  }

  async remove(userId: string, providerId: string): Promise<void> {
    const owner = requireOwner(userId)
    requireApiKeyProvider(providerId)
    try {
      await this.store.deleteMany({ where: { userId: owner, provider: providerId } })
    } catch {
      throw new ProviderCredentialError("CREDENTIAL_STORAGE_UNAVAILABLE")
    }
  }

  async status(userId: string): Promise<ProviderCredentialStatus[]> {
    const owner = requireOwner(userId)
    const providers = providerRegistry.getProviders()
    const keyProviderIds = providers.filter((provider) => provider.authType === "api_key").map((provider) => provider.id)
    let credentials: Array<{ provider: string; encryptedValue: string }>
    try {
      credentials = await this.store.findMany({
        where: { userId: owner, provider: { in: keyProviderIds } },
        select: { provider: true, encryptedValue: true },
      })
    } catch {
      throw new ProviderCredentialError("CREDENTIAL_STORAGE_UNAVAILABLE")
    }
    const persisted = new Map(credentials.map((row) => [row.provider, row.encryptedValue]))
    const policy = this.policy()
    return providers.map((provider) => {
      const encryptedValue = persisted.get(provider.id)
      let personalState: ProviderCredentialStatus["personalState"] = "missing"
      if (encryptedValue !== undefined) {
        try {
          readPersonalKey(encryptedValue)
          personalState = "configured"
        } catch {
          personalState = "unreadable"
        }
      }
      const executionSupport = getProviderExecutionSupport(provider.id)
      const operatorKey = policy.operatorKeys[provider.id]
      const hasOperatorKey = provider.authType === "api_key" && policy.allowOperatorFallback &&
        typeof operatorKey === "string" && providerApiKeySchema.safeParse(operatorKey).success
      const source = personalState === "configured" ? "personal"
        : personalState === "unreadable" ? "none"
        : executionSupport === "local" ? "local"
        : hasOperatorKey ? "operator" : "none"
      return {
        providerId: provider.id,
        personalState,
        source,
        executionSupport,
        hasKey: personalState === "configured",
        operatorFallbackEnabled: policy.allowOperatorFallback,
      }
    })
  }

  async resolve(userId: string, providerId: string): Promise<ResolvedProviderCredential> {
    const owner = requireOwner(userId)
    const provider = requireProvider(providerId)
    const support = getProviderExecutionSupport(providerId)
    if (support === "unsupported" || support === "setup-required") {
      throw new ProviderCredentialError("UNSUPPORTED_PROVIDER")
    }
    if (providerId === "ollama") return { providerId: "ollama", source: "local" }
    if (provider.authType !== "api_key") throw new ProviderCredentialError("NOT_API_KEY_PROVIDER")
    let row: { encryptedValue: string } | null
    try {
      row = await this.store.findUnique({
        where: { userId_provider: { userId: owner, provider: providerId } },
        select: { encryptedValue: true },
      })
    } catch {
      throw new ProviderCredentialError("CREDENTIAL_STORAGE_UNAVAILABLE")
    }
    if (row !== null) return { providerId, source: "personal", apiKey: readPersonalKey(row.encryptedValue) }
    const policy = this.policy()
    const operatorKey = policy.operatorKeys[providerId]
    if (!policy.allowOperatorFallback || !operatorKey) throw new ProviderCredentialError("MISSING_CREDENTIAL")
    const parsed = providerApiKeySchema.safeParse(operatorKey)
    if (!parsed.success) throw new ProviderCredentialError("INVALID_OPERATOR_CREDENTIAL")
    return { providerId, source: "operator", apiKey: parsed.data }
  }
}

export const providerCredentials = new ProviderCredentialService(prisma.providerCredential, () => ({
  allowOperatorFallback: config.allowOperatorInferenceFallback,
  operatorKeys: {
    openai: config.openaiKey,
    anthropic: config.anthropicKey,
    google: config.googleKey,
    groq: config.groqKey,
    deepseek: config.deepseekKey,
    openrouter: config.openrouterKey,
    together: config.togetherKey,
    mistral: config.mistralKey,
    perplexity: config.perplexityKey,
    deepinfra: config.deepinfraKey,
    cerebras: config.cerebrasKey,
    xai: config.xaiKey,
    cohere: config.cohereKey,
    cloudflare: config.cloudflareKey,
    "venice-ai": config.veniceAIKey,
    alibaba: config.alibabaKey,
    "huggingface-inference": config.huggingfaceKey,
  },
}))
