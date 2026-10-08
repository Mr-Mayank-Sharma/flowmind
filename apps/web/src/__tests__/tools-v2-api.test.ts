import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  tRPCQuery: vi.fn(),
  tRPCMutation: vi.fn(),
}))

vi.mock("@/lib/api/core", () => mocks)

import { toolsV2Api } from "@/lib/api/tools"

describe("tools-v2 session API contract", () => {
  it("forwards an existing durable session ID on tool execution", async () => {
    mocks.tRPCMutation.mockResolvedValue({ sessionId: "tool-session-1", output: "ok" })

    await toolsV2Api.executeTool({
      toolId: "read",
      args: { filePath: "notes.txt" },
      sessionId: "tool-session-1",
      autoApprove: false,
    })

    expect(mocks.tRPCMutation).toHaveBeenCalledWith("toolsV2.executeTool", {
      toolId: "read",
      args: { filePath: "notes.txt" },
      sessionId: "tool-session-1",
      autoApprove: false,
    })
  })

  it("forwards the one-use approval token on destructive execution", async () => {
    mocks.tRPCMutation.mockResolvedValue({ output: "ok" })

    await toolsV2Api.executeTool({
      toolId: "bash",
      args: { cmd: "pwd" },
      autoApprove: true,
      approvalToken: "approval-token-1",
    })

    expect(mocks.tRPCMutation).toHaveBeenCalledWith("toolsV2.executeTool", {
      toolId: "bash",
      args: { cmd: "pwd" },
      autoApprove: true,
      approvalToken: "approval-token-1",
    })
  })

  it("forwards the durable session ID when requesting approval", async () => {
    mocks.tRPCMutation.mockResolvedValue({ approved: true, token: "approval-token-1", sessionId: "tool-session-1" })

    await toolsV2Api.approveToolExecution("bash", { cmd: "pwd" }, "tool-session-1")

    expect(mocks.tRPCMutation).toHaveBeenCalledWith("toolsV2.approveToolExecution", {
      toolId: "bash",
      args: { cmd: "pwd" },
      sessionId: "tool-session-1",
    })
  })
})
