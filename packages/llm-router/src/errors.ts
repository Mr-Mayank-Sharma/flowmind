export type InferenceErrorCode =
  | "INVALID_REQUEST"
  | "PROVIDER_REQUIRED"
  | "PROVIDER_UNAVAILABLE"
  | "MODEL_REQUIRED"
  | "MODEL_UNAVAILABLE"
  | "AMBIGUOUS_MODEL"
  | "UPSTREAM_ERROR"
  | "EMPTY_RESPONSE"

const messages: Record<InferenceErrorCode, string> = {
  INVALID_REQUEST: "Invalid inference request",
  PROVIDER_REQUIRED: "Select an inference provider explicitly",
  PROVIDER_UNAVAILABLE: "The selected inference provider is unavailable or requires unsupported setup",
  MODEL_REQUIRED: "Select a model for the chosen cloud provider",
  MODEL_UNAVAILABLE: "The selected model is unavailable; select an installed local model or an explicit cloud provider",
  AMBIGUOUS_MODEL: "This model belongs to multiple providers; select a provider explicitly",
  UPSTREAM_ERROR: "The selected inference provider failed",
  EMPTY_RESPONSE: "The selected inference provider returned no answer",
}

export class InferenceProviderError extends Error {
  constructor(readonly code: InferenceErrorCode, readonly status?: number) {
    super(messages[code])
    this.name = "InferenceProviderError"
  }
}

export function safeInferenceError(error: unknown): InferenceProviderError {
  return error instanceof InferenceProviderError ? error : new InferenceProviderError("UPSTREAM_ERROR")
}

export type ProviderCredentialErrorCode =
  | "INVALID_OWNER" | "UNKNOWN_PROVIDER" | "INVALID_CREDENTIAL" | "NOT_API_KEY_PROVIDER"
  | "MISSING_CREDENTIAL" | "UNREADABLE_CREDENTIAL" | "INVALID_OPERATOR_CREDENTIAL"
  | "UNSUPPORTED_PROVIDER" | "CREDENTIAL_STORAGE_UNAVAILABLE"

const credentialMessages: Record<ProviderCredentialErrorCode, string> = {
  INVALID_OWNER: "A valid inference owner is required",
  UNKNOWN_PROVIDER: "Unknown inference provider",
  INVALID_CREDENTIAL: "A nonempty API key without control characters is required (maximum 4096 characters)",
  NOT_API_KEY_PROVIDER: "This provider does not support API-key credentials",
  MISSING_CREDENTIAL: "Add a personal API key for the selected provider",
  UNREADABLE_CREDENTIAL: "The saved API key cannot be read; replace or remove it",
  INVALID_OPERATOR_CREDENTIAL: "The operator credential is invalid; contact the administrator",
  UNSUPPORTED_PROVIDER: "The selected provider requires unsupported account or adapter setup",
  CREDENTIAL_STORAGE_UNAVAILABLE: "Provider credential storage is unavailable",
}

export class ProviderCredentialError extends Error {
  constructor(readonly code: ProviderCredentialErrorCode) {
    super(credentialMessages[code])
    this.name = "ProviderCredentialError"
  }
}

export function safeInferenceFailure(error: unknown): ProviderCredentialError | InferenceProviderError {
  return error instanceof ProviderCredentialError ? error : safeInferenceError(error)
}
