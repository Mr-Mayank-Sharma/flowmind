import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { rejectUnboundedToolExecution } from "../types"

export const BashToolInfo: ToolInfo = {
  id: "bash",
  init: () => ({
    id: "bash",
    description: "Execute shell commands (unavailable until the verified bounded worker capability is available).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to execute" },
        timeout: { type: "number", description: "Optional timeout in milliseconds (default 120000)" },
        workdir: { type: "string", description: "Working directory for the command" },
      },
      required: ["command"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      rejectUnboundedToolExecution("bash")
    },
  }),
}

export function createBashTool(): ToolInfo {
  return BashToolInfo
}
