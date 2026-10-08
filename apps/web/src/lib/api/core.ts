import type { startRegistration } from "@simplewebauthn/browser"

export const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001"
export const AUTH_CHANGED_EVENT = "flowmind:auth-changed"
let authEpoch = 0
let refreshFlight: Promise<AuthResponse> | null = null

function secureCookie(): string {
  return typeof location !== "undefined" && location.protocol === "https:" ? ";Secure" : ""
}

export function getToken(): string | null {
  if (typeof document === "undefined") return null
  const match = document.cookie.match(/(?:^|;\s*)flowmind_token=([^;]*)/)
  try { return match?.[1] ? decodeURIComponent(match[1]) : null } catch { return null }
}

export function setToken(token: string) {
  document.cookie = `flowmind_token=${encodeURIComponent(token)};path=/;max-age=900;SameSite=Lax${secureCookie()}`
  document.cookie = `flowmind_session=1;path=/;max-age=604800;SameSite=Lax${secureCookie()}`
}

export function setUserCookie(user: User) {
  const encoded = encodeURIComponent(JSON.stringify(user))
  document.cookie = `flowmind_user=${encoded};path=/;max-age=900;SameSite=Lax${secureCookie()}`
}

export function clearAuth() {
  authEpoch++
  if (typeof document === "undefined") return
  const hadAuth = !!getToken() || !!localStorage.getItem("flowmind_user") || /(?:^|;\s*)flowmind_session=/.test(document.cookie)
  document.cookie = "flowmind_token=;path=/;max-age=0"
  document.cookie = "flowmind_refresh=;path=/;max-age=0"
  document.cookie = "flowmind_user=;path=/;max-age=0"
  document.cookie = "flowmind_session=;path=/;max-age=0"
  localStorage.removeItem("flowmind_user")
  clearAccountCaches()
  if (hadAuth && typeof window !== "undefined") window.dispatchEvent(new Event(AUTH_CHANGED_EVENT))
}

function clearAccountCaches() {
  localStorage.removeItem("flowmind_chat_data")
  localStorage.removeItem("flowmind_host_client")
}

export function acceptAuthResponse(data: AuthResponse): AuthResponse {
  const previous = localStorage.getItem("flowmind_user")
  let previousId: unknown
  try { previousId = previous ? JSON.parse(previous)?.id : undefined } catch { previousId = undefined }
  if (previousId !== data.user.id) {
    authEpoch++
    clearAccountCaches()
  }
  setToken(data.token)
  setUserCookie(data.user)
  document.cookie = "flowmind_refresh=;path=/;max-age=0"
  localStorage.setItem("flowmind_user", JSON.stringify(data.user))
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AUTH_CHANGED_EVENT))
  if (previousId && previousId !== data.user.id && typeof window !== "undefined") window.location.reload()
  return data
}

export interface User {
  id: string
  email: string
  name: string | null
  role: string
  tier: string
}

export interface AuthResponse {
  user: User
  token: string
}

export interface MfaChallenge {
  mfaRequired: true
  challengeToken: string
  expiresAt: string
}

export type LoginResponse = AuthResponse | MfaChallenge

export interface ProviderMfaEnrollment {
  kind: "mfa_enrollment"
  enrollmentToken: string
  secret: string
  otpauthUrl: string
  expiresAt: string
}

export interface ProviderPasskeyEnrollment {
  kind: "passkey_enrollment"
  options: Parameters<typeof startRegistration>[0]
  expiresAt: string
}

export type ProviderConfirmation = ProviderMfaEnrollment | ProviderPasskeyEnrollment
  | { kind: "provider_link"; provider: "google" | "github"; url: string }
  | (AuthResponse & { kind: "complete" })

export interface Framework {
  id: string
  name: string
  icon: string
  status: "running" | "stopped" | "error"
  port: number
  version: string
  pid: number | null
  models: number
  description: string
  category: string
}

export interface SystemMetrics {
  cpuPercent: number
  ramPercent: number
  ramUsedGb: string
  ramTotalGb: string
  gpuPercent: number | null
  gpuTemp: number | null
  vramUsedGb: string | null
  vramTotalGb: string
  diskPercent: number
  diskUsedGb: string
  diskTotalGb: string
  networkUpMbps: string
  networkDownMbps: string
  processes: number
  loadAvg: string
  uptime: string
  servicesRunning: number
  servicesTotal: number
}

export interface ActivityEntry {
  id: string
  type: "success" | "info" | "warning" | "error"
  message: string
  time: string
  timestamp: string
}

export interface GPUMetrics {
  id: string
  name: string
  utilization: number
  memoryUtil: number
  temperature: number
  vramTotal: string
  vramUsed: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {}
}

function responseError(json: unknown, status: number): ApiError {
  const error = record(json).error
  if (typeof error === "string") return new ApiError(error, "ERROR", status)
  const target = record(record(error).json ?? error)
  const code = record(target.data).code ?? target.code
  return new ApiError(typeof target.message === "string" ? target.message : "Request failed", typeof code === "string" ? code : "ERROR", status)
}

export class ApiError extends Error {
  readonly code: string
  readonly httpStatus: number

  constructor(message: string, code = "UNKNOWN", httpStatus = 0) {
    super(message)
    this.name = "ApiError"
    this.code = code
    this.httpStatus = httpStatus
  }
}

async function parseResponse(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(`Unexpected response from server (HTTP ${res.status})`, "PARSE_ERROR", res.status)
  }
}

interface CallOptions {
  retry?: boolean
  token?: string
}

function parseAuthResponse(value: unknown): AuthResponse {
  const data = record(value)
  const user = record(data.user)
  if (typeof data.token !== "string" || !data.token || typeof user.id !== "string" || !user.id
    || typeof user.email !== "string" || (user.name !== null && typeof user.name !== "string")
    || typeof user.role !== "string" || typeof user.tier !== "string") {
    throw new ApiError("Invalid authentication response", "PARSE_ERROR")
  }
  return { token: data.token, user: { id: user.id, email: user.email, name: user.name, role: user.role, tier: user.tier } }
}

async function withAuthLock<T>(operation: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request("flowmind-auth", operation)
  if (typeof window !== "undefined") throw new ApiError("Sign in requires HTTPS and a browser with Web Locks support", "BROWSER_UNSUPPORTED")
  return operation()
}

async function fetchResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try { return await fetch(input, init) } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error
    throw new ApiError("Network error — cannot reach server", "NETWORK_ERROR")
  }
}

async function readResult(response: Response): Promise<unknown> {
  const json = await parseResponse(response)
  if (!response.ok || record(json).error) throw responseError(json, response.status)
  if (!("data" in record(record(json).result))) throw new ApiError("Missing server result", "PARSE_ERROR", response.status)
  return record(record(json).result).data
}

async function authRequest(procedure: string, input: unknown): Promise<unknown> {
  const token = getToken()
  return readResult(await fetchResponse(`${API_URL}/trpc/${procedure}`, {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json", "X-FlowMind-Client": "browser", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(input), signal: AbortSignal.timeout(15_000),
  }))
}

function cachedAccountId(): string | null {
  try {
    const id = record(JSON.parse(localStorage.getItem("flowmind_user") ?? "null")).id
    return typeof id === "string" ? id : null
  } catch { return null }
}

export interface AccountSnapshot {
  accountId: string | null
  epoch: number
}

export function getAccountSnapshot(): AccountSnapshot {
  return { accountId: cachedAccountId(), epoch: authEpoch }
}

async function securityRequest(procedure: string, input: unknown, accountId: string | null): Promise<unknown> {
  const requireSameAccount = () => {
    if (accountId !== cachedAccountId()) throw new ApiError("Account changed during security request", "SESSION_CHANGED")
  }
  requireSameAccount()
  const token = getToken()
  let result: unknown
  try { result = await authRequest(procedure, input) } catch (error) {
    if (!(error instanceof ApiError) || error.httpStatus !== 401) throw error
    requireSameAccount()
    await refreshUnderLock(token)
    requireSameAccount()
    result = await authRequest(procedure, input)
  }
  requireSameAccount()
  return result
}

export function authenticateBrowser(procedure: "auth.login" | "auth.ssoCallback" | "auth.samlCallback" | "auth.verifyWebauthnLogin", input: unknown): Promise<LoginResponse>
export function authenticateBrowser(procedure: "auth.register" | "auth.completeMfa" | "auth.disableMfa", input: unknown): Promise<AuthResponse>
export function authenticateBrowser(procedure: "auth.verifyWebauthn" | "auth.removePasskey", input: unknown): Promise<AuthResponse>
export function authenticateBrowser(procedure: "auth.confirmMfa" | "auth.confirmProviderMfa", input: unknown): Promise<AuthResponse & { recoveryCodes: string[] }>
export async function authenticateBrowser(procedure: string, input: unknown): Promise<LoginResponse> {
  const accountId = cachedAccountId()
  const securityChange = procedure === "auth.confirmMfa" || procedure === "auth.confirmProviderMfa" || procedure === "auth.disableMfa"
    || (["auth.ssoCallback", "auth.samlCallback"].includes(procedure) && record(input).purpose === "link")
    || procedure === "auth.verifyWebauthn" || procedure === "auth.removePasskey"
  return withAuthLock(async () => {
    const data = record(await (securityChange ? securityRequest(procedure, input, accountId) : authRequest(procedure, input)))
    if (data.mfaRequired === true) {
      if (!["auth.login", "auth.ssoCallback", "auth.samlCallback", "auth.verifyWebauthnLogin"].includes(procedure) || typeof data.challengeToken !== "string" || !data.challengeToken
        || typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) throw new ApiError("Invalid authenticator challenge", "PARSE_ERROR")
      return { mfaRequired: true, challengeToken: data.challengeToken, expiresAt: data.expiresAt }
    }
    if (procedure === "auth.confirmMfa" || procedure === "auth.confirmProviderMfa") {
      if (!Array.isArray(data.recoveryCodes) || data.recoveryCodes.length !== 10 || !data.recoveryCodes.every((code): code is string => typeof code === "string")) throw new ApiError("Invalid recovery codes", "PARSE_ERROR")
      return { ...acceptAuthResponse(parseAuthResponse(data)), recoveryCodes: data.recoveryCodes }
    }
    return acceptAuthResponse(parseAuthResponse(data))
  })
}

function parsePasskeyEnrollment(data: Record<string, unknown>): ProviderPasskeyEnrollment {
  const invalid = () => new ApiError("Invalid passkey enrollment response", "PARSE_ERROR")
  const options = record(data.options)
  const rp = record(options.rp)
  const user = record(options.user)
  const selection = record(options.authenticatorSelection)
  if (typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))
    || typeof rp.id !== "string" || !rp.id || typeof rp.name !== "string" || !rp.name
    || typeof user.id !== "string" || !/^[A-Za-z0-9_-]{1,86}$/.test(user.id)
    || typeof user.name !== "string" || typeof user.displayName !== "string"
    || typeof options.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(options.challenge)
    || selection.residentKey !== "required" || selection.userVerification !== "required"
    || options.attestation !== "none" || !Array.isArray(options.pubKeyCredParams) || options.pubKeyCredParams.length === 0
    || !Array.isArray(options.excludeCredentials)) throw invalid()
  const pubKeyCredParams = options.pubKeyCredParams.map((entry): Parameters<typeof startRegistration>[0]["pubKeyCredParams"][number] => {
    const value = record(entry)
    if (value.type !== "public-key" || typeof value.alg !== "number" || !Number.isInteger(value.alg)) throw invalid()
    return { type: "public-key", alg: value.alg }
  })
  const excludeCredentials = options.excludeCredentials.map((entry): NonNullable<Parameters<typeof startRegistration>[0]["excludeCredentials"]>[number] => {
    const value = record(entry)
    if (value.type !== "public-key" || typeof value.id !== "string" || !/^[A-Za-z0-9_-]{1,1366}$/.test(value.id)) throw invalid()
    if (value.transports === undefined) return { type: "public-key", id: value.id }
    if (!Array.isArray(value.transports) || value.transports.length > 7) throw invalid()
    const transports = value.transports.map((transport) => {
      switch (transport) {
        case "ble": case "cable": case "hybrid": case "internal": case "nfc": case "smart-card": case "usb": return transport
        default: throw invalid()
      }
    })
    return { type: "public-key", id: value.id, transports }
  })
  if (options.timeout !== undefined && (typeof options.timeout !== "number" || !Number.isFinite(options.timeout) || options.timeout <= 0)) throw invalid()
  return { kind: "passkey_enrollment", expiresAt: data.expiresAt, options: {
    rp: { id: rp.id, name: rp.name }, user: { id: user.id, name: user.name, displayName: user.displayName },
    challenge: options.challenge, pubKeyCredParams, excludeCredentials, attestation: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    ...(typeof options.timeout === "number" ? { timeout: options.timeout } : {}),
    extensions: { credProps: true },
  } }
}

export async function confirmProviderBrowser(input: { provider: string; state: string; code?: string; error?: string }): Promise<ProviderConfirmation> {
  const accountId = cachedAccountId()
  return withAuthLock(async () => {
    const data = record(await securityRequest("auth.ssoCallback", { ...input, purpose: "security" }, accountId))
    if (data.kind === "complete") return { kind: "complete", ...acceptAuthResponse(parseAuthResponse(data)) }
    if (data.kind === "passkey_enrollment") return parsePasskeyEnrollment(data)
    if (data.kind === "provider_link" && (data.provider === "google" || data.provider === "github") && typeof data.url === "string") {
      return { kind: "provider_link", provider: data.provider, url: data.url }
    }
    if (data.kind !== "mfa_enrollment" || typeof data.enrollmentToken !== "string" || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(data.enrollmentToken)
      || typeof data.secret !== "string" || !/^[A-Z2-7]{16,128}$/.test(data.secret) || typeof data.otpauthUrl !== "string" || !data.otpauthUrl.startsWith("otpauth://totp/")
      || typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) throw new ApiError("Invalid provider confirmation response", "PARSE_ERROR")
    return { kind: "mfa_enrollment", enrollmentToken: data.enrollmentToken, secret: data.secret, otpauthUrl: data.otpauthUrl, expiresAt: data.expiresAt }
  })
}

async function refreshUnderLock(failedToken: string | null): Promise<AuthResponse> {
    const currentToken = getToken()
    if (currentToken && currentToken !== failedToken) {
      return parseAuthResponse({ token: currentToken, user: JSON.parse(localStorage.getItem("flowmind_user") ?? "null") })
    }
    const epoch = authEpoch
    try {
      const result = parseAuthResponse(await authRequest("auth.refresh", {}))
      if (epoch !== authEpoch) throw new ApiError("Account changed during refresh", "SESSION_CHANGED")
      return acceptAuthResponse(result)
    } catch (error) {
      if (error instanceof ApiError && error.httpStatus === 401) {
        clearAuth()
        throw new ApiError("Session expired — please sign in again", "UNAUTHORIZED", 401)
      }
      throw error
    }
}

export function refreshBrowserSession(failedToken = getToken()): Promise<AuthResponse> {
  if (refreshFlight) return refreshFlight
  refreshFlight = withAuthLock(() => refreshUnderLock(failedToken)).finally(() => { refreshFlight = null })
  return refreshFlight
}

export async function logoutBrowser(): Promise<void> {
  await withAuthLock(async () => {
    await authRequest("auth.logout", {})
    clearAuth()
  })
}

const publicAuthProcedures = new Set(["auth.login", "auth.completeMfa", "auth.register", "auth.refresh", "auth.logout", "auth.ssoCallback", "auth.samlCallback", "auth.samlLogin", "auth.samlMetadata", "auth.ssoUrl", "auth.ssoProviders", "auth.requestPasswordReset", "auth.resetPassword", "auth.webauthnAuthOptions", "auth.verifyWebauthnLogin"])

export async function authenticatedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const startingAccount = cachedAccountId()
  const requireSameAccount = () => {
    if (startingAccount && startingAccount !== cachedAccountId()) throw new ApiError("Account changed during request", "SESSION_CHANGED")
  }
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const base = new URL(API_URL)
  if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname.replace(/\/$/, "")}/trpc/`)) {
    throw new ApiError("Refusing to send browser credentials to a different API", "FORBIDDEN")
  }
  const procedure = url.pathname.split("/trpc/")[1] ?? ""
  if (procedure.includes(",") || url.searchParams.has("batch")) throw new ApiError("Authenticated transport requires unbatched operations", "BAD_REQUEST")
  const request = async (token: string | null) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set("X-FlowMind-Client", "browser")
    if (token) headers.set("Authorization", `Bearer ${token}`)
    else headers.delete("Authorization")
    return fetchResponse(input instanceof Request ? input.clone() : input, { ...init, headers, credentials: "include" })
  }
  const token = getToken()
  const response = await request(token)
  requireSameAccount()
  if (response.status !== 401 || publicAuthProcedures.has(procedure)) return response
  await response.body?.cancel()
  await refreshBrowserSession(token)
  requireSameAccount()
  const retryToken = getToken()
  const retried = await request(retryToken)
  requireSameAccount()
  if (retried.status === 401) {
    if (getToken() !== retryToken) throw new ApiError("Session changed during request", "SESSION_CHANGED")
    clearAuth()
  }
  return retried
}

async function trpcCall<T>(method: "GET" | "POST", procedure: string, body?: unknown, opts?: CallOptions, baseUrl?: string): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  const token = opts?.token ?? getToken()
  if (token) headers["Authorization"] = `Bearer ${token}`

  const apiUrl = baseUrl?.trim() ? baseUrl.trim().replace(/\/+$/, "") : API_URL
  const url = method === "GET" ? `${apiUrl}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(body ?? {}))}` : `${apiUrl}/trpc/${procedure}`

  const init: RequestInit = { method, headers, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined }
  const response = opts?.retry === false
    ? await fetchResponse(url, { ...init, credentials: "omit" })
    : await authenticatedFetch(url, init)
  return await readResult(response) as T
}

export async function tRPCMutation<T>(procedure: string, input: unknown): Promise<T> {
  return trpcCall<T>("POST", procedure, input)
}

export async function tRPCQuery<T>(procedure: string, input?: unknown): Promise<T> {
  return trpcCall<T>("GET", procedure, input ?? {})
}

export function singleFlightAuthQuery<T>(procedure: "auth.me" | "auth.getMfaStatus" | "auth.passkeys" | "auth.linkedProviders" | "auth.samlOrganizations"): () => Promise<T> {
  let pending: { epoch: number; token: string | null; accountId: string | null; promise: Promise<T> } | null = null
  return () => {
    const epoch = authEpoch
    const token = getToken()
    const accountId = cachedAccountId()
    if (pending && pending.epoch === epoch && pending.token === token && pending.accountId === accountId) return pending.promise
    const promise = tRPCQuery<T>(procedure).finally(() => {
      if (pending?.promise === promise) pending = null
    })
    pending = { epoch, token, accountId, promise }
    return promise
  }
}

export async function tRPCQueryAs<T>(procedure: string, token: string, input?: unknown): Promise<T> {
  return trpcCall<T>("GET", procedure, input ?? {}, { token, retry: false })
}

export async function tRPCMutationAs<T>(procedure: string, token: string, input: unknown): Promise<T> {
  return trpcCall<T>("POST", procedure, input, { token, retry: false })
}

export async function tRPCQueryAsHost<T>(procedure: string, hostUrl: string, token: string, input?: unknown): Promise<T> {
  return trpcCall<T>("GET", procedure, input ?? {}, { token, retry: false }, hostUrl)
}

export async function tRPCMutationAsHost<T>(procedure: string, hostUrl: string, token: string, input: unknown): Promise<T> {
  return trpcCall<T>("POST", procedure, input, { token, retry: false }, hostUrl)
}
