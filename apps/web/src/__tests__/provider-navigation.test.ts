import { afterEach, describe, expect, it, vi } from "vitest"
import { continueProviderRequest } from "@/lib/provider-navigation"

afterEach(() => vi.unstubAllGlobals())

describe("provider security navigation", () => {
  it("stores only purpose and a safe return hint for an allowed provider endpoint", () => {
    const setItem = vi.fn()
    const assign = vi.fn()
    vi.stubGlobal("sessionStorage", { setItem })
    vi.stubGlobal("window", { location: { assign } })
    const state = "a".repeat(43)
    const url = `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`
    continueProviderRequest(url, "security", "https://attacker.invalid")
    expect(setItem.mock.calls).toEqual([[`flowmind-oauth-purpose:${state}`, "security"], [`flowmind-oauth-return:${state}`, "/home"]])
    expect(assign).toHaveBeenCalledWith(url)
  })

  it.each(["https://attacker.invalid/", "javascript:alert(1)", "https://github.com/other", "https://github.com/login/oauth/authorize?state=invalid", `https://user@github.com/login/oauth/authorize?state=${"a".repeat(43)}`])("rejects an invalid provider navigation: %s", (url) => {
    const setItem = vi.fn()
    const assign = vi.fn()
    vi.stubGlobal("sessionStorage", { setItem })
    vi.stubGlobal("window", { location: { assign } })
    expect(() => continueProviderRequest(url, "link")).toThrow()
    expect(setItem).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })
})
