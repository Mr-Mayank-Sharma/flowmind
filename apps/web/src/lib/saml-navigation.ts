import { internalAuthRedirect } from "./auth-redirect"

const statePattern = /^[A-Za-z0-9_-]{43}$/
const handoffPattern = /^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/

export function continueSamlRequest(request: { url: string; relayState: string }, purpose: "login" | "link", destination = "/settings?tab=security"): void {
  const parsed = new URL(request.url)
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash
    || !statePattern.test(request.relayState) || parsed.searchParams.getAll("RelayState").length !== 1
    || parsed.searchParams.get("RelayState") !== request.relayState || parsed.searchParams.getAll("SAMLRequest").length !== 1
    || !parsed.searchParams.get("SAMLRequest")) throw new Error("Invalid organization sign-in request. Start again.")
  sessionStorage.setItem(`flowmind-saml-purpose:${request.relayState}`, purpose)
  sessionStorage.setItem(`flowmind-saml-return:${request.relayState}`, internalAuthRedirect(destination))
  window.location.assign(parsed.href)
}

export function parseSamlCallback(location: { search: string; hash: string }): { state: string; handoffToken: string } {
  const params = new URLSearchParams(location.hash.slice(1))
  const state = params.get("state") ?? ""
  const handoffToken = params.get("handoffToken") ?? ""
  if (location.search || [...params.keys()].length !== 2 || params.getAll("state").length !== 1
     || params.getAll("handoffToken").length !== 1 || !statePattern.test(state) || !handoffPattern.test(handoffToken)) {
    throw new Error("Invalid or expired organization sign-in callback. Return to sign in and start again.")
  }
  return { state, handoffToken }
}
