import { tRPCQuery, tRPCMutation } from "./core"

export interface OllamaModel {
  id: string
  providerId: "ollama"
  provider: "ollama"
  local: true
  available: true
  name: string
  size: number
  modified: string
  digest: string
  parameterSize: string
  quantization: string
  family: string
}

export interface RegistryModel {
  id: string
  name: string
  providerId: string
  context: number
  maxOutput: number
  capabilities?: string[]
}

export interface ProviderCredentialStatus {
  providerId: string
  personalState: "missing" | "configured" | "unreadable"
  source: "personal" | "operator" | "local" | "none"
  executionSupport: "local" | "text" | "media" | "setup-required" | "unsupported"
  hasKey: boolean
  operatorFallbackEnabled: boolean
}

export interface ModelProvider extends ProviderCredentialStatus {
  id: string
  name: string
  available: boolean
  modelCount: number
}

export interface ModelSelection {
  providerId: string
  modelId: string
}

export interface ProviderModelsData {
  providers: ModelProvider[]
  localModels: OllamaModel[]
  registryModels: RegistryModel[]
  runtimeHealth: { online: boolean; status: string }
}

export const modelsApi = {
  list: () => tRPCQuery<OllamaModel[]>("models.list"),
  getProviders: () => tRPCQuery<ModelProvider[]>("models.getProviders"),
  listModels: (providerId?: string) =>
    tRPCQuery<RegistryModel[]>("toolsV2.listModels", providerId ? { providerId } : undefined),
  pullModel: (name: string) =>
    tRPCMutation<{ status: string; name: string; progress: number }>("models.pullModel", { name }),
  deleteModel: (name: string) =>
    tRPCMutation<{ success: boolean }>("models.deleteModel", { name }),
  searchModels: (query?: string) =>
    tRPCQuery<{ name: string; size: number }[]>("models.searchModels", { query: query ?? "" }),
  getRuntimeHealth: () => tRPCQuery<{ online: boolean; status: string }>("models.getRuntimeHealth"),
  setProviderKey: (providerId: string, apiKey: string) =>
    tRPCMutation<{ success: boolean }>("toolsV2.setProviderKey", { providerId, apiKey }),
  removeProviderKey: (providerId: string) =>
    tRPCMutation<{ success: boolean }>("toolsV2.removeProviderKey", { providerId }),
  getProviderKeys: () => tRPCQuery<ProviderCredentialStatus[]>("toolsV2.getProviderKeys"),
}
