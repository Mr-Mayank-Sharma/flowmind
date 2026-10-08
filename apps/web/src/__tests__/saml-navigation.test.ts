import { afterEach, describe, expect, it, vi } from "vitest"
import { continueSamlRequest, parseSamlCallback } from "@/lib/saml-navigation"

const state = "a".repeat(43)
const handoffToken = `12345678-1234-1234-1234-123456789abc.${"b".repeat(43)}`
const url = `https://idp.example.test/sso?SAMLRequest=encoded-request&RelayState=${state}`

afterEach(() => vi.unstubAllGlobals())

describe("organization sign-in navigation", () => {
  it("stores only safe operation hints for the matching configured HTTPS redirect", () => {
    const setItem = vi.fn()
    const assign = vi.fn()
    vi.stubGlobal("sessionStorage", { setItem })
    vi.stubGlobal("window", { location: { assign } })
    continueSamlRequest({ url, relayState: state }, "link", "https://attacker.invalid")
    expect(setItem.mock.calls).toEqual([[`flowmind-saml-purpose:${state}`, "link"], [`flowmind-saml-return:${state}`, "/home"]])
    expect(assign).toHaveBeenCalledWith(url)
  })

  it.each([
    url.replace("https:", "http:"), "javascript:alert(1)", url.replace("https://", "https://user@"),
    `${url}#fragment`, `${url}&RelayState=${state}`, url.replace(state, "b".repeat(43)),
    url.replace("SAMLRequest=encoded-request&", ""), url.replace("encoded-request", ""), `${url}&SAMLRequest=duplicate`,
  ])("rejects ambiguous or unsafe organization navigation: %s", (invalidUrl) => {
    const setItem = vi.fn()
    const assign = vi.fn()
    vi.stubGlobal("sessionStorage", { setItem })
    vi.stubGlobal("window", { location: { assign } })
    expect(() => continueSamlRequest({ url: invalidUrl, relayState: state }, "login")).toThrow("Invalid organization")
    expect(setItem).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it("parses only a fragment-bound durable handoff, never an assertion", () => {
    expect(parseSamlCallback({ search: "", hash: `#state=${state}&handoffToken=${handoffToken}` })).toEqual({ state, handoffToken })
  })

  it.each([
    { search: "?state=query", hash: `#state=${state}&handoffToken=${handoffToken}` },
    { search: "", hash: "" },
    { search: "", hash: `#state=${state}&handoffToken=${handoffToken}&state=${state}` },
    { search: "", hash: `#state=${state}&handoffToken=${handoffToken}&handoffToken=${handoffToken}` },
    { search: "", hash: `#state=${state}&handoffToken=${handoffToken}&SAMLResponse=unsigned` },
    { search: "", hash: `#state=invalid&handoffToken=${handoffToken}` },
    { search: "", hash: `#state=${state}&handoffToken=invalid` },
  ])("rejects malformed callbacks without trusting caller claims", (location) => {
    expect(() => parseSamlCallback(location)).toThrow("Invalid or expired organization sign-in callback")
  })
})
