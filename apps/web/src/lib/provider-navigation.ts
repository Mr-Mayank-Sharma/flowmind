import { internalAuthRedirect } from "./auth-redirect"

export function continueProviderRequest(url: string, purpose: "link" | "security", destination = "/settings?tab=security"): void {
  const parsed = new URL(url)
  const endpoint = parsed.origin + parsed.pathname
  const state = parsed.searchParams.get("state")
  if (!["https://accounts.google.com/o/oauth2/v2/auth", "https://github.com/login/oauth/authorize"].includes(endpoint)
    || parsed.username || parsed.password || !state || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("Invalid provider request; restart from security settings")
  sessionStorage.setItem(`flowmind-oauth-purpose:${state}`, purpose)
  sessionStorage.setItem(`flowmind-oauth-return:${state}`, internalAuthRedirect(destination))
  window.location.assign(parsed.href)
}
