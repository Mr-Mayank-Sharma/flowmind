import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { rejectUnboundedToolExecution } from "../types"

export const ApplyPatchToolInfo: ToolInfo = {
  id: "apply_patch",
  init: () => ({
    id: "apply_patch",
    description: "Apply a patch to multiple files at once (unavailable until bounded patch writeback is wired).",
    parameters: {
      type: "object",
      properties: {
        patchText: { type: "string", description: "The patch text in the patch format" },
      },
      required: ["patchText"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      rejectUnboundedToolExecution("apply_patch")
    },
  }),
}

export function createApplyPatchTool(): ToolInfo {
  return ApplyPatchToolInfo
}
