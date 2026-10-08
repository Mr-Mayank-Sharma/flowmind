import { registerTool, requireToolWorkspace, type ToolResult } from "./registry.js"

function readPositiveInteger(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value < 1) {
    throw new Error(`${field} must be a positive safe integer`)
  }
  return value
}

export function registerFilesystemTools(): void {
  registerTool({
    name: "read_file",
    description: "Read a file from the authenticated owner workspace. Paths are workspace-relative.",
    parameters: [
      { name: "path", type: "string", description: "Owner-workspace-relative file path", required: true },
      { name: "offset", type: "number", description: "Line number to start reading from (1-indexed)", required: false },
      { name: "limit", type: "number", description: "Maximum number of lines to read", required: false },
    ],
    execute: async (args, context): Promise<ToolResult> => {
      const workspace = requireToolWorkspace(context)
      if (typeof args.path !== "string" || !args.path) throw new Error("path is required")
      const offset = readPositiveInteger(args.offset, "offset", 1)
      const limit = readPositiveInteger(args.limit, "limit", Number.MAX_SAFE_INTEGER)
      const filePath = workspace.relativePath(args.path)
      const content = await workspace.readText(filePath)
      const lines = content.split("\n")
      const selected = lines.slice(offset - 1, offset - 1 + limit)
      return {
        success: true,
        output: selected.map((line, index) => `${offset + index}: ${line}`).join("\n") || "(empty file)",
        data: { totalLines: lines.length, shownLines: selected.length, path: filePath },
      }
    },
  })

  registerTool({
    name: "write_file",
    description: "Write a file in the authenticated owner workspace. Paths are workspace-relative.",
    parameters: [
      { name: "path", type: "string", description: "Owner-workspace-relative file path", required: true },
      { name: "content", type: "string", description: "Content to write to the file", required: true },
    ],
    execute: async (args, context): Promise<ToolResult> => {
      const workspace = requireToolWorkspace(context)
      if (typeof args.path !== "string" || !args.path || typeof args.content !== "string") {
        throw new Error("path and content are required")
      }
      const filePath = workspace.relativePath(args.path)
      await workspace.writeFile(filePath, args.content)
      return {
        success: true,
        output: `Written ${args.content.length} bytes to ${filePath}`,
        data: { path: filePath, size: args.content.length },
      }
    },
  })

  registerTool({
    name: "list_files",
    description: "List files in the authenticated owner workspace. No host paths are accepted.",
    parameters: [
      { name: "path", type: "string", description: "Owner-workspace-relative directory path; defaults to the workspace root", required: false },
    ],
    execute: async (args, context): Promise<ToolResult> => {
      const workspace = requireToolWorkspace(context)
      const requestedPath = args.path === undefined ? "." : args.path
      if (typeof requestedPath !== "string" || !requestedPath) throw new Error("path must be a string")
      const directoryPath = requestedPath === "." ? null : workspace.relativePath(requestedPath)
      const entries = await workspace.listFiles()
      if (directoryPath !== null && !entries.some((entry) => entry.path === directoryPath && entry.kind === "directory")) {
        return { success: false, output: "", error: `Directory not found: ${directoryPath}` }
      }
      const prefix = directoryPath === null ? "" : `${directoryPath}/`
      const children = entries.filter((entry) => {
        if (!entry.path.startsWith(prefix)) return false
        return !entry.path.slice(prefix.length).includes("/")
      })
      const items = children.map((entry) => `${entry.kind === "directory" ? "[dir]" : "[file]"} ${entry.path}`)
      return { success: true, output: items.join("\n"), data: { entries: items, count: items.length } }
    },
  })

  registerTool({
    name: "edit_file",
    description: "Edit is unavailable until the CLI mutation contract is fully wired.",
    parameters: [
      { name: "path", type: "string", description: "Owner-workspace-relative file path", required: true },
      { name: "oldString", type: "string", description: "Exact text to find", required: true },
      { name: "newString", type: "string", description: "Replacement text", required: true },
    ],
    execute: async (): Promise<ToolResult> => ({
      success: false,
      output: "",
      error: "Tool edit_file is unavailable until the bounded CLI mutation contract is complete",
      data: { code: "CONFINEMENT_UNAVAILABLE" },
    }),
  })

  registerTool({
    name: "delete_file",
    description: "Delete is unavailable until the CLI mutation contract is fully wired.",
    parameters: [{ name: "path", type: "string", description: "Owner-workspace-relative file path", required: true }],
    execute: async (): Promise<ToolResult> => ({
      success: false,
      output: "",
      error: "Tool delete_file is unavailable until the bounded CLI mutation contract is complete",
      data: { code: "CONFINEMENT_UNAVAILABLE" },
    }),
  })

  registerTool({
    name: "glob_files",
    description: "Glob is unavailable until bounded workspace search is fully wired.",
    parameters: [
      { name: "pattern", type: "string", description: "Workspace-relative file pattern", required: true },
      { name: "path", type: "string", description: "Owner-workspace-relative base directory", required: false },
    ],
    execute: async (): Promise<ToolResult> => ({
      success: false,
      output: "",
      error: "Tool glob_files is unavailable until bounded workspace search is complete",
      data: { code: "CONFINEMENT_UNAVAILABLE" },
    }),
  })
}
