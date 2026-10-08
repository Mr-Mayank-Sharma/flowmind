import { TenantWorkspace, WorkspaceError } from "@flowmind/workspace"

export interface ToolContext {
  readonly ownerId: string
  readonly workspace: TenantWorkspace
}

export function createToolContext(ownerId: string, workspace: TenantWorkspace): ToolContext {
  if (!ownerId || !(workspace instanceof TenantWorkspace)) {
    throw new WorkspaceError("INVALID_ROOT", "CLI tool context requires an owner-bound workspace capability")
  }
  if (workspace.ownerId !== ownerId) {
    throw new WorkspaceError("INVALID_OWNER", "CLI tool workspace does not belong to the execution owner")
  }
  return Object.freeze({ ownerId, workspace })
}

export function requireToolWorkspace(context: ToolContext | undefined): TenantWorkspace {
  if (!context?.ownerId) {
    throw new WorkspaceError("INVALID_OWNER", "CLI filesystem tools require an authenticated workspace owner")
  }
  if (!(context.workspace instanceof TenantWorkspace)) {
    throw new WorkspaceError("INVALID_ROOT", "CLI filesystem tools require an owner-bound workspace capability")
  }
  if (context.workspace.ownerId !== context.ownerId) {
    throw new WorkspaceError("INVALID_OWNER", "CLI tool workspace does not belong to the execution owner")
  }
  return context.workspace
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: ToolParameter[]
  execute: (args: Record<string, any>, context?: ToolContext) => Promise<ToolResult>
}

export interface ToolParameter {
  name: string
  type: "string" | "number" | "boolean" | "array" | "object"
  description: string
  required: boolean
}

export interface ToolResult {
  success: boolean
  output: string
  error?: string
  data?: any
}

export function unavailableToolResult(name: string): ToolResult {
  return {
    success: false,
    output: "",
    error: `Tool ${name} is unavailable without a verified owner-bound workspace or sandbox capability`,
    data: { code: "CONFINEMENT_UNAVAILABLE" },
  }
}

const tools = new Map<string, ToolDefinition>()

export function registerTool(tool: ToolDefinition): void {
  tools.set(tool.name, tool)
}

export function getTool(name: string): ToolDefinition | undefined {
  return tools.get(name)
}

export function listTools(): ToolDefinition[] {
  return Array.from(tools.values())
}

export function getToolNames(): string[] {
  return Array.from(tools.keys())
}

export async function executeTool(name: string, args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
  const tool = tools.get(name)
  if (!tool) {
    return { success: false, output: "", error: `Unknown tool: ${name}. Available: ${getToolNames().join(", ")}` }
  }
  try {
    return await tool.execute(args, context)
  } catch (err: any) {
    return { success: false, output: "", error: `Tool ${name} failed: ${err.message}` }
  }
}

export function getToolDescriptions(): string {
  const lines = listTools().map(t => {
    const params = t.parameters.map(p => `    ${p.name} (${p.type})${p.required ? " [required]" : ""} — ${p.description}`).join("\n")
    return `  • ${t.name}: ${t.description}\n${params}`
  })
  return lines.join("\n\n")
}
