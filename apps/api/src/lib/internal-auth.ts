const INTERNAL_TOKEN_ENV_NAMES = ["AGENT_API_KEY", "INTERNAL_API_KEY", "INTERNAL_API_TOKEN"] as const

export function resolveInternalApiToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const name of INTERNAL_TOKEN_ENV_NAMES) {
    const value = env[name]
    if (value?.trim() && !/\p{Cc}/u.test(value)) return value
  }
  return undefined
}

export { INTERNAL_TOKEN_ENV_NAMES }
