import { describe, expect, it } from "vitest"
import { resolveInternalApiToken } from "../lib/internal-auth"

describe("internal service token aliases", () => {
  it("uses the first configured non-empty alias consistently", () => {
    expect(resolveInternalApiToken({ AGENT_API_KEY: "", INTERNAL_API_KEY: "key-b", INTERNAL_API_TOKEN: "key-c" })).toBe("key-b")
    expect(resolveInternalApiToken({ AGENT_API_KEY: "key-a", INTERNAL_API_KEY: "key-b", INTERNAL_API_TOKEN: "key-c" })).toBe("key-a")
  })

  it("fails closed for blank or control-character tokens", () => {
    expect(resolveInternalApiToken({ AGENT_API_KEY: "   ", INTERNAL_API_KEY: "bad\nkey", INTERNAL_API_TOKEN: "" })).toBeUndefined()
  })
})
