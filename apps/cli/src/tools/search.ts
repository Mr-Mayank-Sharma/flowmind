import { registerTool, requireToolWorkspace, type ToolResult } from "./registry.js"

function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf("{")
  if (start === -1) return [pattern]
  const end = pattern.indexOf("}", start + 1)
  if (end === -1) return [pattern]
  const alternatives = pattern.slice(start + 1, end).split(",")
  return alternatives.flatMap((alternative) => expandBraces(`${pattern.slice(0, start)}${alternative}${pattern.slice(end + 1)}`))
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`)
}

function createIncludeMatcher(input: unknown): RegExp | undefined {
  if (input === undefined) return undefined
  if (typeof input !== "string" || !input) throw new Error("include must be a non-empty string")
  const alternatives = expandBraces(input).map(globToRegExp)
  return new RegExp(alternatives.map((alternative) => alternative.source.slice(1, -1)).join("|"))
}

function basename(filePath: string): string {
  const separator = filePath.lastIndexOf("/")
  return separator === -1 ? filePath : filePath.slice(separator + 1)
}

async function searchWorkspace(
  args: Record<string, unknown>,
  context: Parameters<typeof requireToolWorkspace>[0],
  literal: boolean,
): Promise<ToolResult> {
  const workspace = requireToolWorkspace(context)
  if (typeof args.pattern !== "string" || !args.pattern) throw new Error("pattern is required")
  const matcher = literal ? undefined : new RegExp(args.pattern)
  const include = createIncludeMatcher(args.include)
  const requestedPath = args.path === undefined ? "." : args.path
  if (typeof requestedPath !== "string" || !requestedPath) throw new Error("path must be a string")
  const directoryPath = requestedPath === "." ? null : workspace.relativePath(requestedPath)
  const entries = await workspace.listFiles()
  if (directoryPath !== null && !entries.some((entry) => entry.path === directoryPath && entry.kind === "directory")) {
    return { success: false, output: "", error: `Directory not found: ${directoryPath}` }
  }

  const prefix = directoryPath === null ? "" : `${directoryPath}/`
  const files = entries.filter((entry) => {
    if (entry.kind !== "file" || !entry.path.startsWith(prefix)) return false
    return include === undefined || include.test(basename(entry.path))
  })
  const matches: string[] = []
  for (const file of files) {
    const content = await workspace.readText(file.path)
    const lines = content.split("\n")
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ""
      if (literal ? line.includes(args.pattern) : matcher?.test(line)) {
        matches.push(`${file.path}:${index + 1}: ${line}`)
      }
      if (matcher) matcher.lastIndex = 0
    }
  }
  const shown = matches.slice(0, 100)
  const output = shown.length === 0 ? "No matches found." : shown.join("\n")
  return { success: true, output, data: { matches: shown, count: matches.length, truncated: matches.length > shown.length } }
}

export function registerSearchTools(): void {
  registerTool({
    name: "search_code",
    description: "Search authenticated owner-workspace files with a regular expression.",
    parameters: [
      { name: "pattern", type: "string", description: "Regular expression to search for", required: true },
      { name: "path", type: "string", description: "Owner-workspace-relative directory; defaults to the workspace root", required: false },
      { name: "include", type: "string", description: "File glob filter such as '*.ts' or '*.{ts,tsx}'", required: false },
    ],
    execute: (args, context) => searchWorkspace(args, context, false),
  })

  registerTool({
    name: "grep_code",
    description: "Search authenticated owner-workspace files for literal text without invoking a shell.",
    parameters: [
      { name: "pattern", type: "string", description: "Text to search for", required: true },
      { name: "path", type: "string", description: "Owner-workspace-relative directory; defaults to the workspace root", required: false },
      { name: "include", type: "string", description: "File glob filter such as '*.ts'", required: false },
    ],
    execute: (args, context) => searchWorkspace(args, context, true),
  })
}
