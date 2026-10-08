import type { ProviderFacade, CompletionRequest, CompletionResult, StreamCallbacks, Message, ToolCall, Usage } from "../types"
import { InferenceProviderError } from "../errors"
import { parseProviderData, providerEvents, protectProvider, readProviderData } from "./response"

interface AnthropicRequest {
  model: string
  messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>
  system?: string | Array<{ type: string; text: string }>
  max_tokens: number
  stream?: boolean
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  tools?: Array<{
    name: string
    description: string
    input_schema: Record<string, unknown>
  }>
  tool_choice?: { type: "auto" | "any" | "tool"; name?: string }
}

interface AnthropicResponse {
  id: string
  type: string
  role: string
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>
  model: string
  stop_reason: string | null
  usage: { input_tokens: number; output_tokens: number }
}

interface AnthropicStreamEvent {
  type: string
  index?: number
  delta?: { text?: string; stop_reason?: string; type?: string; partial_json?: string }
  content_block?: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }
  content_block_delta?: { type: string; text?: string; partial_json?: string }
  message?: { id: string; model: string; usage?: { input_tokens?: number; output_tokens?: number } }
  usage?: { input_tokens?: number; output_tokens?: number }
}

function convertMessages(messages: Message[]): { msgs: AnthropicRequest["messages"]; system: string | undefined } {
  let system: string | undefined
  const msgs: AnthropicRequest["messages"] = []

  for (const m of messages) {
    if (m.role === "system") {
      system = typeof m.content === "string" ? m.content : m.content.map((c) => "text" in c ? c.text : "").join("\n")
      continue
    }

    if (m.role === "tool") {
      msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }] })
      continue
    }

    if (m.role === "assistant" && m.tool_calls) {
      const content: Array<Record<string, unknown>> = []
      if (m.content) {
        if (typeof m.content === "string") content.push({ type: "text", text: m.content })
        else content.push(...(m.content as unknown as Array<Record<string, unknown>>))
      }
      for (const tc of m.tool_calls) {
        content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: JSON.parse(tc.function.arguments) })
      }
      msgs.push({ role: "assistant", content })
      continue
    }

    if (typeof m.content === "string") {
      msgs.push({ role: m.role, content: m.content })
    } else {
      msgs.push({ role: m.role, content: m.content as unknown as Array<Record<string, unknown>> })
    }
  }

  return { msgs, system }
}

function convertTools(tools: NonNullable<CompletionRequest["tools"]>): AnthropicRequest["tools"] {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }))
}

function convertToolChoice(tc: NonNullable<CompletionRequest["tool_choice"]>): AnthropicRequest["tool_choice"] {
  if (tc === "auto") return { type: "auto" }
  if (tc === "required") return { type: "any" }
  if (tc === "none") return undefined
  if (typeof tc === "object" && "function" in tc) {
    return { type: "tool", name: tc.function.name }
  }
  return { type: "auto" }
}

function mapStopReason(reason: string | null): string {
  if (reason === "end_turn") return "stop"
  if (reason === "max_tokens") return "max_tokens"
  if (reason === "tool_use") return "tool_calls"
  return reason ?? "stop"
}

export function createAnthropicProvider(apiKey?: string): ProviderFacade {
  const baseUrl = "https://api.anthropic.com/v1"

  async function complete(req: CompletionRequest): Promise<CompletionResult> {
    const { msgs, system } = convertMessages(req.messages)
    const anthropicReq: AnthropicRequest = {
      model: req.model ?? "claude-sonnet-4-20250514",
      messages: msgs,
      max_tokens: req.maxTokens ?? 8192,
      temperature: req.temperature,
      top_p: req.topP,
      stop_sequences: req.stop ? (Array.isArray(req.stop) ? req.stop : [req.stop]) : undefined,
    }
    if (system) anthropicReq.system = system
    if (req.tools) anthropicReq.tools = convertTools(req.tools)
    if (req.tool_choice) anthropicReq.tool_choice = convertToolChoice(req.tool_choice)

    const res = await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(anthropicReq),
      signal: req.signal,
    })

    const data = await readProviderData<AnthropicResponse>(res)
    if (!Array.isArray(data.content) || !data.stop_reason) throw new InferenceProviderError("UPSTREAM_ERROR")
    const textParts: string[] = []
    let toolCalls: ToolCall[] | undefined

    for (const block of data.content) {
      if (block.type === "text" && block.text) textParts.push(block.text)
      if (block.type === "tool_use" && block.id && block.name) {
        if (!toolCalls) toolCalls = []
        toolCalls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        })
      }
    }

    const message: Message = { role: "assistant", content: textParts.join("") }
    if (toolCalls) message.tool_calls = toolCalls

    const usage: Usage = {
      prompt_tokens: data.usage.input_tokens,
      completion_tokens: data.usage.output_tokens,
      total_tokens: data.usage.input_tokens + data.usage.output_tokens,
    }

    return { message, finish_reason: mapStopReason(data.stop_reason), usage, model: data.model, provider: "anthropic" }
  }

  async function stream(req: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResult> {
    const { msgs, system } = convertMessages(req.messages)
    const anthropicReq: AnthropicRequest = {
      model: req.model ?? "claude-sonnet-4-20250514",
      messages: msgs,
      max_tokens: req.maxTokens ?? 8192,
      stream: true,
      temperature: req.temperature,
      top_p: req.topP,
      stop_sequences: req.stop ? (Array.isArray(req.stop) ? req.stop : [req.stop]) : undefined,
    }
    if (system) anthropicReq.system = system
    if (req.tools) anthropicReq.tools = convertTools(req.tools)
    if (req.tool_choice) anthropicReq.tool_choice = convertToolChoice(req.tool_choice)

    const res = await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(anthropicReq),
      signal: req.signal,
    })

    let fullContent = ""
    const collectedToolCalls = new Map<number, { id: string; name: string; input: string }>()
    let finishReason = "stop"
    let finalModel = anthropicReq.model
    const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    let finished = false

    for await (const data of providerEvents(res, req.signal)) {
      const event = parseProviderData<AnthropicStreamEvent>(data)
      if (event.message?.model) finalModel = event.message.model
      const counts = event.usage ?? event.message?.usage
      if (counts) {
        usage.prompt_tokens = counts.input_tokens ?? usage.prompt_tokens
        usage.completion_tokens = counts.output_tokens ?? usage.completion_tokens
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
      }
      if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        const block = event.content_block
        if (!Number.isInteger(event.index) || event.index! < 0 || event.index! >= 32 || !block.id || !block.name) {
          throw new InferenceProviderError("UPSTREAM_ERROR")
        }
        collectedToolCalls.set(event.index!, { id: block.id, name: block.name, input: "" })
      }
      if (event.type === "content_block_start" && event.content_block?.type === "text" && event.content_block.text) {
        fullContent += event.content_block.text
        callbacks.onChunk?.({ delta: { content: event.content_block.text }, model: finalModel, provider: "anthropic" })
      }
      if (event.type === "content_block_delta") {
        const delta = event.delta ?? event.content_block_delta
        if (delta?.type === "text_delta" && delta.text) {
          fullContent += delta.text
          callbacks.onChunk?.({ delta: { content: delta.text }, model: finalModel, provider: "anthropic" })
        }
        if (delta?.type === "input_json_delta" && delta.partial_json) {
          const call = collectedToolCalls.get(event.index ?? -1)
          if (!call) throw new InferenceProviderError("UPSTREAM_ERROR")
          call.input += delta.partial_json
        }
      }
      if (event.type === "message_delta" && event.delta?.stop_reason) {
        finishReason = mapStopReason(event.delta.stop_reason)
      }
      if (event.type === "message_stop" || event.type === "message_complete") { finished = true; break }
    }
    if (!finished) throw new InferenceProviderError("UPSTREAM_ERROR")
    const toolCalls: ToolCall[] = [...collectedToolCalls.values()].map((tc) => ({
        id: tc.id, type: "function",
        function: { name: tc.name, arguments: tc.input || "{}" },
      }))

    const resultMessage: Message = { role: "assistant", content: fullContent }
    if (toolCalls.length > 0) resultMessage.tool_calls = toolCalls

    const result: CompletionResult = {
      message: resultMessage,
      finish_reason: finishReason,
      usage,
      model: finalModel,
      provider: "anthropic",
    }

    return result
  }

  return protectProvider({ id: "anthropic", baseUrl, complete, stream })
}
