import { tRPCQuery, singleFlightAuthQuery, tRPCMutation, authenticateBrowser, confirmProviderBrowser, refreshBrowserSession, logoutBrowser, type User, type LoginResponse } from "./core"
import type { startAuthentication, startRegistration } from "@simplewebauthn/browser"

export interface SamlConfig {
  idpEntityId: string
  idpSsoUrl: string
  idpCertificate: string
  attributeMapping: { email: string; name: string }
}

export interface SamlOrganization {
  id: string
  name: string
  role: "OWNER" | "ADMIN" | "MEMBER"
  configured: boolean
  linked: boolean
}

export interface SamlSettingsResponse {
  config: SamlConfig | null
  entityId: string
  acsUrl: string
  metadataUrl: string
}

export interface SamlCallbackInput {
  state: string
  handoffToken: string
  purpose: "login" | "link"
}

export type ProviderConfirmationInput = { provider: "google" | "github"; token?: string } & (
  | { action: "mfa_enroll" | "mfa_disable" | "link_google" | "link_github" | "passkey_enroll"; targetCredentialId?: never }
  | { action: "passkey_remove"; targetCredentialId: string }
)

export const authApi = {
  login: (input: { email: string; password: string }) =>
    authenticateBrowser("auth.login", input),
  completeMfa: (input: { challengeToken: string; code: string }) =>
    authenticateBrowser("auth.completeMfa", input),
  register: (input: { email: string; password: string; name?: string }) =>
    authenticateBrowser("auth.register", input),
  me: singleFlightAuthQuery<User>("auth.me"),
  refresh: () => refreshBrowserSession(),
  logout: logoutBrowser,
  ssoUrl: (provider: string) =>
    tRPCMutation<{ url: string }>("auth.ssoUrl", { provider }),
  ssoCallback: (input: { provider: string; purpose?: "login" | "link"; code?: string; state: string; error?: string }) =>
    authenticateBrowser("auth.ssoCallback", input),
  samlLogin: (orgId: string) =>
    tRPCMutation<{ url: string; relayState: string }>("auth.samlLogin", { orgId }),
  samlCallback: (input: SamlCallbackInput) =>
    authenticateBrowser("auth.samlCallback", input),
  linkSaml: (input: { orgId: string; currentPassword: string; token?: string }) =>
    tRPCMutation<{ url: string; relayState: string }>("auth.linkSaml", input),
  samlOrganizations: singleFlightAuthQuery<SamlOrganization[]>("auth.samlOrganizations"),
  samlSettings: (orgId: string) => tRPCQuery<SamlSettingsResponse>("auth.samlSettings", { orgId }),
  setupSaml: (input: SamlConfig & { orgId: string }) =>
    tRPCMutation<{ success: boolean }>("auth.setupSaml", input),
  linkProvider: (input: { provider: "google" | "github"; currentPassword: string; token?: string }) =>
    tRPCMutation<{ url: string }>("auth.linkProvider", input),
  startProviderConfirmation: (input: ProviderConfirmationInput) =>
    tRPCMutation<{ url: string }>("auth.startProviderConfirmation", input),
  confirmProvider: confirmProviderBrowser,
  confirmProviderMfa: (input: { enrollmentToken: string; token: string }) =>
    authenticateBrowser("auth.confirmProviderMfa", input),
  linkedProviders:
    singleFlightAuthQuery<{ passwordAvailable: boolean; mfaEnabled: boolean; providers: Array<{ id: "google" | "github"; name: string; configured: boolean; linked: boolean; legacy: boolean }> }>("auth.linkedProviders"),
  ssoProviders: () =>
    tRPCQuery<Array<{ id: string; name: string }>>("auth.ssoProviders"),
  requestPasswordReset: (input: { email: string }) =>
    tRPCMutation<{ success: boolean; message: string }>("auth.requestPasswordReset", input),
  resetPassword: (input: { token: string; newPassword: string }) =>
    tRPCMutation<{ success: boolean }>("auth.resetPassword", input),
  changePassword: (input: { currentPassword: string; newPassword: string }) =>
    tRPCMutation<{ success: boolean }>("auth.changePassword", input),
  getMfaStatus:
    singleFlightAuthQuery<{ enabled: boolean; pendingSetup: boolean; passwordAvailable: boolean }>("auth.getMfaStatus"),
  setupMfa: (currentPassword: string) =>
    tRPCMutation<{ secret: string; otpauthUrl: string; expiresAt: string }>("auth.setupMfa", { currentPassword }),
  confirmMfa: (input: { currentPassword: string; token: string }) =>
    authenticateBrowser("auth.confirmMfa", input),
  disableMfa: (input: { currentPassword: string; token: string }) =>
    authenticateBrowser("auth.disableMfa", input),
  webauthnAuthOptions: () =>
    tRPCMutation<Parameters<typeof startAuthentication>[0]>("auth.webauthnAuthOptions", {}),
  registerWebauthn: (input: { currentPassword: string; token?: string }) =>
    tRPCMutation<Parameters<typeof startRegistration>[0]>("auth.registerWebauthn", input),
  verifyWebauthn: (credential: Awaited<ReturnType<typeof startRegistration>>) =>
    authenticateBrowser("auth.verifyWebauthn", { credential }),
  verifyWebauthnLogin: (credential: Awaited<ReturnType<typeof startAuthentication>>): Promise<LoginResponse> =>
    authenticateBrowser("auth.verifyWebauthnLogin", { credential }),
  passkeys: singleFlightAuthQuery<{
    passwordAvailable: boolean
    mfaEnabled: boolean
    credentials: Array<{
      id: string
      createdAt: string
      lastUsedAt: string | null
      credentialDeviceType: string | null
      credentialBackedUp: boolean
    }>
  }>("auth.passkeys"),
  removePasskey: (input: { id: string; currentPassword: string; token?: string }) =>
    authenticateBrowser("auth.removePasskey", input),
}
