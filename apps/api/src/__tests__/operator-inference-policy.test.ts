import { describe, expect, it, vi } from "vitest"

vi.mock("dotenv", () => ({ config: vi.fn() }))
vi.mock("../infrastructure", () => ({ logger: { info: vi.fn() } }))

import { operatorInferenceFallbackSchema } from "../lib/config"

describe("operator inference policy configuration", () => {
  it("defaults to false and parses exact boolean strings", () => {
    expect(operatorInferenceFallbackSchema.parse(undefined)).toBe(false)
    expect(operatorInferenceFallbackSchema.parse("false")).toBe(false)
    expect(operatorInferenceFallbackSchema.parse("true")).toBe(true)
  })

  it.each(["", "0", "1", "yes", "FALSE", " true ", false, true])("rejects ambiguous configuration %s", (value) => {
    expect(operatorInferenceFallbackSchema.safeParse(value).success).toBe(false)
  })
})
