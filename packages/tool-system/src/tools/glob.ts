import { minimatch } from "minimatch"
import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { requireToolWorkspace } from "../types"
import { WorkspaceError } from "@flowmind/workspace"

export const GlobToolInfo: ToolInfo = {
  id: "glob",
  init: () => ({
    id: "glob",
    description: "Find files matching a glob pattern. Use this to locate files by name patterns across the codebase.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The glob pattern to match files against (e.g. '**/*.ts', 'src/**/*.tsx')" },
        path: { type: "string", description: "The owner-workspace-relative directory to search in. Defaults to the workspace root." },
      },
      required: ["pattern"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      const workspace = requireToolWorkspace(ctx)

      if (typeof args.pattern !== "string" || !args.pattern) throw new Error("pattern is required")
      const pattern = workspace.relativePath(args.pattern)
      const searchPath = args.path === undefined ? null : workspace.relativePath(args.path)

      await ctx.ask({
        permission: "glob",
        patterns: [pattern],
        always: ["*"],
        metadata: { pattern, path: searchPath ?? "." },
      })

      const limit = 100
      const entries = await workspace.listFiles()
      if (searchPath !== null && !entries.some((entry) => entry.path === searchPath && entry.kind === "directory")) {
        throw new WorkspaceError("NOT_FOUND", "Workspace search directory was not found")
      }
      const prefix = searchPath === null ? "" : `${searchPath}/`
      const matches = entries.filter((entry) => {
        if (entry.kind !== "file" || !entry.path.startsWith(prefix)) return false
        return minimatch(entry.path.slice(prefix.length), pattern, { matchBase: true, nonegate: true, nocomment: true })
      })
      const files = matches.slice(0, limit).map((entry) => entry.path)

      if (files.length === 0) {
        return {
          title: pattern,
          output: "No files found",
          metadata: { count: 0, truncated: false },
        }
      }

      const truncated = matches.length > limit
      return {
        title: pattern,
        output: files.join("\n") + (truncated
          ? `\n\n(Results are truncated: showing first ${limit} results. Consider using a more specific pattern.)`
          : ""),
        metadata: { count: files.length, truncated },
      }
    },
  }),
}

export function createGlobTool(): ToolInfo {
  return GlobToolInfo
}
