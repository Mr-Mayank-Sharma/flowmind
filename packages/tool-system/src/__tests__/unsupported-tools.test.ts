import { describe, expect, it } from "vitest"
import { createApplyPatchTool } from "../tools/apply_patch"
import { createBashTool } from "../tools/bash"
import { createGrepTool } from "../tools/grep"
import type { ToolContext } from "../types"

const context: ToolContext = {
  sessionId: "session",
  messageId: "message",
  agent: "test",
  async ask() {},
  metadata() {},
}

describe("unbounded tool boundaries", () => {
  it.each([
    ["grep", createGrepTool, { pattern: "secret" }],
    ["bash", createBashTool, { command: "printf secret" }],
    ["apply_patch", createApplyPatchTool, { patchText: "*** Begin Patch\n*** End Patch" }],
  ])("rejects %s without a verified bounded capability", async (_name, createTool, args) => {
    await expect(createTool().init().execute(args, context)).rejects.toMatchObject({ code: "CONFINEMENT_UNAVAILABLE" })
  })
})
