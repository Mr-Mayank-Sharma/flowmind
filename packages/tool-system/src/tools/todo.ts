import { createHash } from "node:crypto"
import { WorkspaceError } from "@flowmind/workspace"
import type { ToolInfo, ToolContext, ExecuteResult } from "../types"
import { requireToolWorkspace } from "../types"

interface TodoItem {
  content: string
  status: "pending" | "in_progress" | "completed" | "cancelled"
  priority: "high" | "medium" | "low"
}

const MAX_TODO_ITEMS = 100
const MAX_TODO_CONTENT_BYTES = 4_096

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function parseTodoItems(value: unknown, source: string): TodoItem[] {
  if (!Array.isArray(value)) throw new Error(`${source} must be an array`)
  if (value.length > MAX_TODO_ITEMS) throw new Error(`${source} exceeds the ${MAX_TODO_ITEMS}-item limit`)

  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(`${source}[${index}] must be an object`)
    if (typeof item.content !== "string" || Buffer.byteLength(item.content, "utf8") > MAX_TODO_CONTENT_BYTES) {
      throw new Error(`${source}[${index}].content must be a string of at most ${MAX_TODO_CONTENT_BYTES} bytes`)
    }
    if (item.status !== "pending" && item.status !== "in_progress" && item.status !== "completed" && item.status !== "cancelled") {
      throw new Error(`${source}[${index}].status is invalid`)
    }
    if (item.priority !== "high" && item.priority !== "medium" && item.priority !== "low") {
      throw new Error(`${source}[${index}].priority is invalid`)
    }
    return {
      content: item.content,
      status: item.status,
      priority: item.priority,
    }
  })
}

function todosPath(ctx: ToolContext): ReturnType<NonNullable<ToolContext["workspace"]>["relativePath"]> {
  const workspace = requireToolWorkspace(ctx)
  if (!ctx.sessionId) throw new Error("Todo execution requires a session")
  const sessionKey = createHash("sha256").update(ctx.sessionId, "utf8").digest("hex")
  return workspace.relativePath(`.flowmind/todos/${sessionKey}.json`)
}

export const TodoWriteToolInfo: ToolInfo = {
  id: "todowrite",
  init: () => ({
    id: "todowrite",
    description: "Create and manage owner-bound task lists for multi-step operations. Tracks progress across the session.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "List of tasks to track",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Brief description of the task" },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
              priority: { type: "string", enum: ["high", "medium", "low"] },
            },
            required: ["content", "status", "priority"],
          },
        },
      },
      required: ["todos"],
    },
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ExecuteResult> {
      const workspace = requireToolWorkspace(ctx)
      const inputTodos = parseTodoItems(args.todos, "todos")
      const filePath = todosPath(ctx)

      try {
        await workspace.writeFile(filePath, JSON.stringify(inputTodos))
      } catch (error) {
        if (error instanceof WorkspaceError) throw error
        throw new Error("Todo state could not be stored")
      }

      const active = inputTodos.filter((t) => t.status === "in_progress")
      const pending = inputTodos.filter((t) => t.status === "pending")
      const done = inputTodos.filter((t) => t.status === "completed" || t.status === "cancelled")

      const output = [
        `## Tasks (${inputTodos.length} total)`,
        "",
        ...(active.length ? [`### In Progress (${active.length})`, ...active.map((t) => `- ${t.content} [${t.priority}]`), ""] : []),
        ...(pending.length ? [`### Pending (${pending.length})`, ...pending.map((t) => `- ${t.content} [${t.priority}]`), ""] : []),
        ...(done.length ? [`### Done/Cancelled (${done.length})`, ...done.map((t) => `- ${t.content} [${t.priority}]`)] : []),
      ].filter(Boolean).join("\n")

      return {
        title: `Updated ${inputTodos.length} tasks`,
        output,
        metadata: { total: inputTodos.length, active: active.length, pending: pending.length, done: done.length },
      }
    },
  }),
}

export function createTodoWriteTool(): ToolInfo {
  return TodoWriteToolInfo
}
