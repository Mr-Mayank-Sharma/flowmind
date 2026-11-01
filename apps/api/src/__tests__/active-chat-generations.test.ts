import { afterEach, describe, expect, it } from "vitest"
import { acquireChatGeneration, isChatGenerationActive, releaseChatGeneration, reserveChatSessionDeletion } from "../services/active-chat-generations"

afterEach(() => releaseChatGeneration("session-a"))

describe("chat generation ownership", () => {
  it("allows one generation and rejects a concurrent one for the same session", () => {
    expect(acquireChatGeneration("session-a")).toBe(true)
    expect(isChatGenerationActive("session-a")).toBe(true)
    expect(acquireChatGeneration("session-a")).toBe(false)
    expect(acquireChatGeneration("session-b")).toBe(true)
  })

  it("atomically rejects deletion during generation and blocks a race", () => {
    expect(acquireChatGeneration("session-a")).toBe(true)
    expect(reserveChatSessionDeletion("session-a")).toBe(false)
    releaseChatGeneration("session-a")
    expect(reserveChatSessionDeletion("session-a")).toBe(true)
    expect(acquireChatGeneration("session-a")).toBe(false)
    releaseChatGeneration("session-a")
  })

  it("releases a session so a later generation can proceed", () => {
    expect(acquireChatGeneration("session-a")).toBe(true)
    releaseChatGeneration("session-a")
    expect(isChatGenerationActive("session-a")).toBe(false)
    expect(acquireChatGeneration("session-a")).toBe(true)
  })
})
