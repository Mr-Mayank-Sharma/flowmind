import path from "node:path"
import { WorkspaceError } from "@flowmind/workspace"
import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { requireToolWorkspace } from "../types"

export const ReadToolInfo: ToolInfo = {
  id: "read",
  init: () => ({
    id: "read",
    description: "Read the contents of a file. Use this to view file contents, check code, or read documentation.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "The owner-workspace-relative path to the file or directory to read (use '.' for the workspace root)" },
        offset: { type: "number", description: "The line number to start reading from (1-indexed)" },
        limit: { type: "number", description: "The maximum number of lines to read (default 2000)" },
      },
      required: ["filePath"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      const workspace = requireToolWorkspace(ctx)
      const offset = args.offset ?? 1
      const limit = args.limit ?? 2000

      if (typeof args.filePath !== "string" || !args.filePath) throw new Error("filePath is required")
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1) {
        throw new Error("offset must be a positive safe integer")
      }
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("limit must be a positive safe integer")
      }
      const filePath = args.filePath === "." ? null : workspace.relativePath(args.filePath)
      const displayPath = filePath ?? "."

      await ctx.ask({
        permission: "read",
        patterns: [displayPath],
        always: ["*"],
        metadata: { filePath: displayPath },
      })

      let content: string | undefined
      if (filePath !== null) {
        try {
          content = await workspace.readText(filePath)
        } catch (error) {
          if (!(error instanceof WorkspaceError) || error.code !== "NOT_REGULAR_FILE") throw error
        }
      }

      if (content === undefined) {
        const entries = await workspace.listFiles()
        if (filePath !== null && !entries.some((entry) => entry.path === filePath && entry.kind === "directory")) {
          throw new WorkspaceError("NOT_REGULAR_FILE", "Workspace read target is not a directory")
        }
        const children = entries.filter((entry) => path.posix.dirname(entry.path) === displayPath)
        const output = children.map((entry) => {
          const name = path.posix.basename(entry.path)
          return entry.kind === "directory" ? `${name}/` : name
        }).sort().join("\n")
        return {
          title: path.posix.basename(displayPath),
          output,
          metadata: { type: "directory", entries: children.length },
        }
      }

      const lines = content.split("\n")
      const total = lines.length

      const start = Math.max(0, offset - 1)
      const end = Math.min(start + limit, total)
      const slice = lines.slice(start, end)
      const output = slice.map((line, i) => `${start + i + 1}: ${line}`).join("\n")

      const header = `<path>${displayPath}</path>\n<type>file</type>\n`
      const footer = start <= 0 && end >= total
        ? `(End of file - total ${total} lines)`
        : `(Showing lines ${start + 1}-${end} of ${total}. Use offset=${end + 1} to continue.)`

      return {
        title: path.posix.basename(displayPath),
        output: header + output + "\n" + footer,
        metadata: { preview: slice[0]?.slice(0, 100), truncated: end < total, lines: total },
      }
    },
  }),
}

export function createReadTool(): ToolInfo {
  return ReadToolInfo
}
