import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { rejectUnboundedToolExecution } from "../types"

export const GrepToolInfo: ToolInfo = {
  id: "grep",
  init: () => ({
    id: "grep",
    description: "Search file contents using regular expressions (unavailable until bounded workspace search is wired).",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The regex pattern to search for in file contents" },
        path: { type: "string", description: "The directory to search in. Defaults to the current working directory." },
        include: { type: "string", description: 'File pattern to include (e.g. "*.ts", "*.{ts,tsx}")' },
      },
      required: ["pattern"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      rejectUnboundedToolExecution("grep")
    },
  }),
}

export function createGrepTool(): ToolInfo {
  return GrepToolInfo
}
