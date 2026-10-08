import { registerTool, unavailableToolResult, type ToolResult } from "./registry.js"

export function registerBashTools(): void {
  registerTool({
    name: "run_bash",
    description: "Execute a shell command (unavailable without a verified bounded worker).",
    parameters: [
      { name: "command", type: "string", description: "Shell command to execute", required: true },
      { name: "timeout", type: "number", description: "Timeout in milliseconds (default 30000)", required: false },
      { name: "description", type: "string", description: "Short description of what the command does", required: false },
    ],
    execute: async (args): Promise<ToolResult> => {
      return unavailableToolResult("run_bash")
    },
  })
}
