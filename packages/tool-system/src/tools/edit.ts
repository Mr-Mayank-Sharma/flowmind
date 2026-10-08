import path from "node:path"
import { createTwoFilesPatch } from "diff"
import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { requireToolWorkspace } from "../types"

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n")
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

interface ReplacerResult {
  found: boolean
  content: string
}

type Replacer = (content: string, oldStr: string, newStr: string) => ReplacerResult | undefined

const simpleReplacer: Replacer = (content, oldStr, newStr) => {
  const idx = content.indexOf(oldStr)
  if (idx === -1) return undefined
  return { found: true, content: content.slice(0, idx) + newStr + content.slice(idx + oldStr.length) }
}

const lineTrimmedReplacer: Replacer = (content, oldStr, newStr) => {
  const oldLines = oldStr.split("\n").map((l) => l.trim())
  const contentLines = content.split("\n")
  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    let match = true
    for (let j = 0; j < oldLines.length; j++) {
      if (contentLines[i + j]?.trim() !== oldLines[j]) {
        match = false
        break
      }
    }
    if (match) {
      const before = contentLines.slice(0, i).join("\n")
      const after = contentLines.slice(i + oldLines.length).join("\n")
      return { found: true, content: before + (before.length > 0 ? "\n" : "") + newStr + (after.length > 0 ? "\n" : "") + after }
    }
  }
  return undefined
}

const whitespaceNormalizedReplacer: Replacer = (content, oldStr, newStr) => {
  const normOld = oldStr.replace(/\s+/g, " ")
  const normContent = content.replace(/\s+/g, " ")
  const idx = normContent.indexOf(normOld)
  if (idx === -1) return undefined
  const origIdx = mapPosition(content, idx)
  if (origIdx === -1) return undefined
  return { found: true, content: content.slice(0, origIdx) + newStr + content.slice(origIdx + oldStr.length) }
}

function mapPosition(content: string, normalizedIdx: number): number {
  let orig = 0
  let norm = 0
  let inSpace = false
  while (orig < content.length && norm < normalizedIdx) {
    const ch = content[orig]
    if (!ch) break
    const isSpace = /\s/.test(ch)
    if (isSpace) {
      if (!inSpace) { norm++; inSpace = true }
    } else {
      norm++; inSpace = false
    }
    orig++
  }
  return norm === normalizedIdx ? orig : -1
}

const replacers: Replacer[] = [
  simpleReplacer,
  lineTrimmedReplacer,
  whitespaceNormalizedReplacer,
]

function applyReplace(content: string, oldStr: string, newStr: string): ReplacerResult {
  for (const replacer of replacers) {
    const result = replacer(content, oldStr, newStr)
    if (result?.found) return result
  }
  return { found: false, content }
}

export const EditToolInfo: ToolInfo = {
  id: "edit",
  init: () => ({
    id: "edit",
    description: "Edit a file by replacing exact text. Use this tool to make targeted changes to files without rewriting the entire file.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "The owner-workspace-relative path to the file to modify" },
        oldString: { type: "string", description: "The text to replace" },
        newString: { type: "string", description: "The text to replace it with (must be different from oldString)" },
        replaceAll: { type: "boolean", description: "Replace all occurrences (default false)" },
      },
      required: ["filePath", "oldString", "newString"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      const workspace = requireToolWorkspace(ctx)
      const oldString = args.oldString
      const newString = args.newString
      const replaceAll = args.replaceAll ?? false

      if (typeof args.filePath !== "string" || !args.filePath || typeof oldString !== "string" || !oldString || typeof newString !== "string") {
        throw new Error("Missing required arguments: filePath, oldString, newString")
      }
      if (typeof replaceAll !== "boolean") throw new Error("replaceAll must be a boolean")
      if (oldString === newString) {
        throw new Error("oldString and newString must differ")
      }

      const filePath = workspace.relativePath(args.filePath)

      await ctx.ask({
        permission: "edit",
        patterns: [filePath],
        always: ["*"],
        metadata: { filePath },
      })

      const content = await workspace.readText(filePath)
      const normalized = normalizeLineEndings(content)
      const ending = detectLineEnding(content)

      if (replaceAll) {
        const result = normalized.split(oldString).join(normalizeLineEndings(newString))
        if (result === normalized) {
          throw new Error(`oldString not found in ${filePath}`)
        }
        const diff = createTwoFilesPatch(filePath, filePath, content, result, "", "")
        await workspace.writeFile(filePath, ending === "\r\n" ? result.replaceAll("\n", "\r\n") : result)
        return {
          title: `Edited ${path.posix.basename(filePath)}`,
          output: `Replaced all occurrences in ${filePath}`,
          metadata: { diff, filePath },
        }
      }

      const result = applyReplace(normalized, normalizeLineEndings(oldString), normalizeLineEndings(newString))
      if (!result.found) {
        throw new Error(`oldString not found in ${filePath}`)
      }

      const diff = createTwoFilesPatch(filePath, filePath, content, result.content, "", "")
      await workspace.writeFile(filePath, ending === "\r\n" ? result.content.replaceAll("\n", "\r\n") : result.content)

      return {
        title: `Edited ${path.posix.basename(filePath)}`,
        output: `Applied edit to ${filePath}`,
        metadata: { diff, filePath },
      }
    },
  }),
}

export function createEditTool(): ToolInfo {
  return EditToolInfo
}
