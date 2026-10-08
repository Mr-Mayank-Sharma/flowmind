import { logger } from "../infrastructure"
import { z } from "zod"
import { MessageRole } from "@flowmind/shared"
import { prisma } from "@flowmind/db"
import { ContextEngine, type ContextChunk } from "@flowmind/context-engine"
import { runAgentLoop, InferenceProviderError, ProviderCredentialError, type AgentTool, type AgentLoopStep } from "@flowmind/llm-router"
import { toolRegistry } from "@flowmind/tool-system"
import { listMcpAgentToolsForUser } from "./mcp-client"
import { config } from "../lib/config"
import { buildOwnerProviderFacade, publicInferenceError, resolveInferenceTarget } from "../lib/llm-factory"
import { openOwnerWorkspace } from "../services/tenant-workspace"
import type { TenantWorkspace } from "@flowmind/workspace"
import { createPrismaToolSessionRepository, ToolSessionService } from "./tool-sessions"
import { ToolExecutionService } from "./tool-execution"
import { createPrismaToolMutationRepository, ToolMutationService } from "./tool-mutations"

let _contextEngine: ContextEngine | null = null
function getContextEngine(): ContextEngine {
  if (!_contextEngine) _contextEngine = new ContextEngine()
  return _contextEngine
}

const AGENT_RUNTIME_URL = config.agentRuntimeUrl

const NON_DESTRUCTIVE_TOOLS = new Set(["read", "glob", "webfetch", "websearch", "http_request", "todowrite"])
const chatToolExecution = new ToolExecutionService(
  new ToolSessionService(createPrismaToolSessionRepository(prisma)),
  toolRegistry,
  undefined,
  new ToolMutationService(createPrismaToolMutationRepository(prisma)),
)

async function buildChatTools(sessionId: string, workspace: TenantWorkspace): Promise<AgentTool[]> {
  const defs = toolRegistry.all().filter((def) => NON_DESTRUCTIVE_TOOLS.has(def.id))
  let executionSession: Promise<{ id: string }> | undefined
  const getExecutionSession = () => executionSession ??= chatToolExecution.createSession(workspace.ownerId)

  const localTools = defs.map((def) => ({
    name: def.id,
    description: def.description,
    parameters: def.parameters,
    async execute(args: Record<string, unknown>): Promise<string> {
      const session = await getExecutionSession()
      const execution = await chatToolExecution.execute({
        ownerId: workspace.ownerId,
        toolId: def.id,
        args,
        sessionId: session.id,
        workspace,
        messageId: `chat_${sessionId}`,
        agent: "chat",
      })
      return execution.result.output
    },
  }))

  let mcpTools: AgentTool[] = []
  try {
    mcpTools = await listMcpAgentToolsForUser(workspace.ownerId)
  } catch (err) {
    logger.warn({ userId: workspace.ownerId, err }, "MCP tool discovery failed, continuing with local tools only")
  }

  return [...localTools, ...mcpTools]
}

const CHAT_SYSTEM_PROMPT = `You are FlowMind, an AI assistant that can use tools to help users accomplish tasks.

You have access to various tools including file operations, web search, code execution, and more.
Use tools when they would help you provide a better answer. Be concise and helpful.

When you need to use a tool, respond with EXACTLY:
CALL_TOOL: toolName(arguments)

After receiving the tool result, continue reasoning and provide your final answer with:
FINAL_ANSWER: your response here

Always aim to be helpful, accurate, and concise.`

const runtimeCredentialCode = z.enum([
  "INVALID_OWNER", "UNKNOWN_PROVIDER", "INVALID_CREDENTIAL", "NOT_API_KEY_PROVIDER", "MISSING_CREDENTIAL",
  "UNREADABLE_CREDENTIAL", "INVALID_OPERATOR_CREDENTIAL", "UNSUPPORTED_PROVIDER", "CREDENTIAL_STORAGE_UNAVAILABLE",
])
const runtimeInferenceCode = z.enum([
  "INVALID_REQUEST", "PROVIDER_REQUIRED", "PROVIDER_UNAVAILABLE", "MODEL_REQUIRED", "MODEL_UNAVAILABLE", "AMBIGUOUS_MODEL", "UPSTREAM_ERROR", "EMPTY_RESPONSE",
])
const runtimeFailureSchema = z.object({ detail: z.object({ code: z.string(), status: z.number().int().min(100).max(599).optional() }) })
const runtimeReplySchema = z.object({ session_id: z.string(), reply: z.string().max(100000) }).strict()

export interface SendMessageInput {
  sessionId: string
  content: string
  files?: { url: string; type: string }[]
  model?: string
  provider?: string
  tools?: string[]
  userId: string
}

export interface SendMessageResult {
  reply: string
  steps?: AgentLoopStep[]
  iterations?: number
  error?: boolean
}

export interface StreamingCallbacks {
  onStep: (step: AgentLoopStep) => void
  onDone: (result: SendMessageResult) => void
  onError: (error: Error) => void
}

export type SaveMessageFn = (role: MessageRole, content: string, options?: { error?: boolean }) => Promise<any>

async function callAgentRuntime(input: SendMessageInput): Promise<string> {
  if (!config.internalApiKey?.trim() || /\p{Cc}/u.test(config.internalApiKey)) throw new InferenceProviderError("PROVIDER_UNAVAILABLE")
  const target = await resolveInferenceTarget({ model: input.model, provider: input.provider })
  const res = await fetch(`${AGENT_RUNTIME_URL}/chat/send`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-internal-token": config.internalApiKey,
    },
    body: JSON.stringify({
      session_id: input.sessionId,
      message: input.content,
      user_id: input.userId,
      model: target.model,
      provider: target.provider,
      tools: input.tools,
    }),
    signal: AbortSignal.timeout(30_000),
  })

  if (!res.ok) {
    const failure = runtimeFailureSchema.safeParse(await res.json().catch(() => null))
    if (!failure.success) throw new InferenceProviderError("UPSTREAM_ERROR", res.status)
    const credential = runtimeCredentialCode.safeParse(failure.data.detail.code)
    if (credential.success) throw new ProviderCredentialError(credential.data)
    const inference = runtimeInferenceCode.safeParse(failure.data.detail.code)
    throw new InferenceProviderError(inference.success ? inference.data : "UPSTREAM_ERROR", failure.data.detail.status ?? res.status)
  }

  const data = runtimeReplySchema.safeParse(await res.json())
  if (!data.success || data.data.session_id !== input.sessionId) throw new InferenceProviderError("UPSTREAM_ERROR")
  if (!data.data.reply.trim()) throw new InferenceProviderError("EMPTY_RESPONSE")
  return data.data.reply
}

export class ChatService {
  async sendMessage(input: SendMessageInput, saveMessage: SaveMessageFn): Promise<{ message: any; reply: string; error: boolean }> {
    const startTime = Date.now()

    await saveMessage(MessageRole.USER, input.content)

    let reply: string
    let isError: boolean
    try {
      let enhancedInput = input
      try {
        const chunks = await getContextEngine().search({ text: input.content, userId: input.userId, topK: 3 })
        if (chunks.length > 0) {
          const contextStr = chunks.map((c: ContextChunk) => c.content).join("\n\n")
          enhancedInput = { ...input, content: `Context:\n${contextStr}\n\nUser: ${input.content}` }
        }
      } catch {
        logger.debug({ userId: input.userId, sessionId: input.sessionId }, "Context engine search failed, proceeding without context");
      }
      reply = await callAgentRuntime(enhancedInput)
      isError = false
    } catch (err) {
      const safe = publicInferenceError(err)
      logger.error({ err: safe, sessionId: input.sessionId, durationMs: Date.now() - startTime }, "Agent runtime call failed")
      reply = safe.message
      isError = true
    }

    const assistantMessage = await saveMessage(MessageRole.ASSISTANT, reply, { error: isError })

    logger.info({ sessionId: input.sessionId, durationMs: Date.now() - startTime, userId: input.userId }, "Message processed")

    return { message: assistantMessage, reply, error: isError }
  }

  async sendMessageWithAgentLoop(
    input: SendMessageInput,
    saveMessage: SaveMessageFn,
    callbacks?: StreamingCallbacks,
  ): Promise<{ message: any; reply: string; steps: AgentLoopStep[]; iterations: number; error: boolean }> {
    const startTime = Date.now()

    await saveMessage(MessageRole.USER, input.content)

    let enrichedContent = input.content
    try {
      const chunks = await getContextEngine().search({ text: input.content, userId: input.userId, topK: 3 })
      if (chunks.length > 0) {
        const contextStr = chunks.map((c: ContextChunk) => c.content).join("\n\n")
        enrichedContent = `Context:\n${contextStr}\n\nUser: ${input.content}`
      }
    } catch {
      logger.debug({ userId: input.userId, sessionId: input.sessionId }, "Context engine search failed, proceeding without context")
    }

    try {
      const target = await resolveInferenceTarget({ model: input.model, provider: input.provider })
      const provider = buildOwnerProviderFacade(input.userId, target)
      const workspace = await openOwnerWorkspace(input.userId)
      let result: Awaited<ReturnType<typeof runAgentLoop>>
      try {
        const tools = await buildChatTools(input.sessionId, workspace)
        result = await runAgentLoop({
          provider,
          model: target.model,
          systemPrompt: CHAT_SYSTEM_PROMPT,
          userMessage: enrichedContent,
          tools,
          maxIterations: 25,
          maxTokens: 4096,
          onStep: (step) => callbacks?.onStep(step),
        })
      } finally {
        await workspace.close()
      }

      const rawReply = typeof result.response === "string" ? result.response : ""
      if (!rawReply.trim()) throw new InferenceProviderError("EMPTY_RESPONSE")
      const reply = rawReply
      const assistantMessage = await saveMessage(MessageRole.ASSISTANT, reply, { error: false })

      logger.info({
        sessionId: input.sessionId,
        durationMs: Date.now() - startTime,
        userId: input.userId,
        iterations: result.iterations,
        error: false,
        toolCalls: result.steps.filter((s) => s.type === "tool_call").length,
      }, "Agent loop completed")

      callbacks?.onDone({ reply, steps: result.steps, iterations: result.iterations, error: false })

      return { message: assistantMessage, reply, steps: result.steps, iterations: result.iterations, error: false }
    } catch (err) {
      const safe = publicInferenceError(err)
      logger.error({ err: safe, sessionId: input.sessionId, durationMs: Date.now() - startTime }, "Agent loop failed")
      const reply = safe.message
      const assistantMessage = await saveMessage(MessageRole.ASSISTANT, reply, { error: true })
      callbacks?.onError(safe)
      return { message: assistantMessage, reply, steps: [], iterations: 0, error: true }
    }
  }
}

export const chatService = new ChatService()
