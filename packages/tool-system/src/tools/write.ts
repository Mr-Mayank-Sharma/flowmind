import path from "node:path"
import { WorkspaceError } from "@flowmind/workspace"
import { createTwoFilesPatch } from "diff"
import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { requireToolWorkspace } from "../types"

export const WriteToolInfo: ToolInfo = {
  id: "write",
  init: () => ({
    id: "write",
    description: "Create or overwrite a file with new content. Use this to write new files or completely replace existing ones.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "The owner-workspace-relative path to the file to write" },
        content: { type: "string", description: "The content to write to the file" },
      },
      required: ["filePath", "content"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      const workspace = requireToolWorkspace(ctx)
      const content = args.content

      if (typeof args.filePath !== "string" || !args.filePath || typeof content !== "string") {
        throw new Error("Missing required arguments: filePath, content")
      }

      const filePath = workspace.relativePath(args.filePath)

      await ctx.ask({
        permission: "edit",
        patterns: [filePath],
        always: ["*"],
        metadata: { filePath },
      })

      let exists = true
      let existingContent = ""
      try {
        existingContent = await workspace.readText(filePath)
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.code !== "NOT_FOUND") throw error
        exists = false
      }
      await workspace.writeFile(filePath, content)

      const diff = exists
        ? createTwoFilesPatch(filePath, filePath, existingContent, content, "", "")
        : createTwoFilesPatch("/dev/null", filePath, "", content, "", "")

      return {
        title: exists ? `Updated ${path.posix.basename(filePath)}` : `Created ${path.posix.basename(filePath)}`,
        output: exists ? `Updated ${filePath}` : `Created ${filePath} (${Buffer.byteLength(content, "utf-8")} bytes)`,
        metadata: { diff, filePath, exists },
      }
    },
  }),
}

export function createWriteTool(): ToolInfo {
  return WriteToolInfo
}
