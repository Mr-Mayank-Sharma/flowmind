import { describe, expect, it } from "vitest"
import { internalAuthRedirect } from "../lib/auth-redirect"

describe("authentication redirects", () => {
  it.each([null, "", "https://evil.invalid", "//evil.invalid", "/\\evil.invalid", "javascript:alert(1)", "/\nevil.invalid", "/\tevil.invalid", " /home"])("rejects unsafe destination %s", (value) => {
    expect(internalAuthRedirect(value)).toBe("/home")
  })

  it.each(["/", "/pipelines", "/chat?session=abc#latest", "/docs/security", "/search?q=https%3A%2F%2Fexample.com"])("preserves internal destination %s", (value) => {
    expect(internalAuthRedirect(value)).toBe(value)
  })
})
