import { createHash, timingSafeEqual } from "node:crypto"
import { PassThrough } from "node:stream"
import { prisma } from "@flowmind/db"
import { InferenceProviderError, type CompletionRequest, type ProviderFacade } from "@flowmind/llm-router"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { config } from "../lib/config"
import { buildOwnerProviderFacade, inferenceModelSchema, publicInferenceError } from "../lib/llm-factory"
import { providerIdSchema } from "../services/provider-credentials"

const BODY_LIMIT = 512 * 1024
const STREAM_BUFFER_LIMIT = 512 * 1024
const STREAM_TOTAL_LIMIT = 2 * 1024 * 1024
const identifier = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.trim().length > 0 && !/\p{Cc}/u.test(value))
const functionName = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)
const contentText = z.string().max(100000)
const toolCall = z.object({
  id: identifier(128), type: z.literal("function"),
  function: z.object({ name: functionName, arguments: contentText }).strict(),
}).strict()
const contentBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: contentText }).strict(),
  z.object({ type: z.literal("image_url"), image_url: z.object({
    url: z.string().max(100000).refine((value) => /^https:\/\/|^data:image\/(png|jpeg|webp);base64,/.test(value) && !/\p{Cc}/u.test(value)),
    detail: z.enum(["low", "high", "auto"]).optional(),
  }).strict() }).strict(),
])
const message = z.object({
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.union([contentText, z.array(contentBlock).max(32)]),
  name: functionName.optional(), tool_calls: z.array(toolCall).min(1).max(32).optional(),
  tool_call_id: identifier(128).optional(),
}).strict().refine((value) => (!value.tool_calls || value.role === "assistant") &&
  (value.role === "tool" ? !!value.tool_call_id : value.tool_call_id === undefined))

function isBoundedJson(value: unknown): boolean {
  let count = 0
  const visit = (item: unknown, depth: number): boolean => {
    if (++count > 4096 || depth > 16) return false
    if (item === null || typeof item === "boolean") return true
    if (typeof item === "number") return Number.isFinite(item)
    if (typeof item === "string") return item.length <= 100000
    if (Array.isArray(item)) return item.length <= 4096 && item.every((child) => visit(child, depth + 1))
    if (typeof item !== "object") return false
    return Object.entries(item).every(([key, child]) => key.length <= 256 &&
      !["__proto__", "prototype", "constructor"].includes(key) && visit(child, depth + 1))
  }
  return visit(value, 0)
}

const jsonObject = z.record(z.unknown()).refine(isBoundedJson)
const namedTool = z.object({ type: z.literal("function"), function: z.object({ name: functionName }).strict() }).strict()
const usage = z.object({ prompt_tokens: z.number().finite().nonnegative(), completion_tokens: z.number().finite().nonnegative(), total_tokens: z.number().finite().nonnegative() }).strict()
const resultSchema = z.object({ message, finish_reason: identifier(64), usage, model: inferenceModelSchema, provider: providerIdSchema }).strict()
const chunkSchema = z.object({
  delta: z.object({
    role: z.enum(["user", "assistant", "system", "tool"]).optional(), content: contentText.optional(),
    tool_calls: z.array(z.object({ id: z.string().max(128), type: z.literal("function"), function: z.object({
      name: z.string().max(128), arguments: contentText,
    }).strict() }).strict()).max(32).optional(),
  }).strict(), finish_reason: identifier(64).optional(), usage: usage.optional(), model: inferenceModelSchema, provider: providerIdSchema,
}).strict()
export const internalInferenceSchema = z.object({
  userId: identifier(128), provider: providerIdSchema.optional(), model: inferenceModelSchema.optional(),
  messages: z.array(message).min(1).max(100),
  temperature: z.number().finite().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32768).optional(),
  topP: z.number().finite().min(0).max(1).optional(),
  stop: z.union([z.string().min(1).max(256), z.array(z.string().min(1).max(256)).min(1).max(16)]).optional(),
  tools: z.array(z.object({ type: z.literal("function"), function: z.object({
    name: functionName, description: z.string().max(10000), parameters: jsonObject,
  }).strict() }).strict()).max(32).optional(),
  tool_choice: z.union([z.enum(["auto", "required", "none"]), namedTool]).optional(),
  response_format: z.object({ type: z.enum(["json_object", "json_schema"]), json_schema: jsonObject.optional() }).strict().optional(),
}).strict().refine((value) => value.messages.reduce((count, entry) => count + (entry.tool_calls?.length ?? 0), 0) <= 32)

export interface InternalInferenceOptions {
  token?: () => string | undefined
  ownerExists?: (userId: string) => Promise<boolean>
  provider?: (userId: string) => ProviderFacade
}

function hasServiceAuthorization(request: FastifyRequest, expected: string | undefined): boolean {
  if (!expected || request.headers.origin !== undefined) return false
  const names = request.raw.rawHeaders.filter((_value, index) => index % 2 === 0).map((name) => name.toLowerCase())
  if (names.filter((name) => name === "authorization" || name === "x-internal-token").length !== 1) return false
  const bearer = request.headers.authorization
  const internal = request.headers["x-internal-token"]
  const supplied = typeof internal === "string" ? internal : typeof bearer === "string" && bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined
  if (!supplied || /\p{Cc}/u.test(supplied)) return false
  return timingSafeEqual(createHash("sha256").update(supplied).digest(), createHash("sha256").update(expected).digest())
}

function errorPayload(error: unknown) {
  const safe = publicInferenceError(error)
  return { code: safe.code, message: safe.message, ...(safe instanceof InferenceProviderError && safe.status ? { status: safe.status } : {}) }
}

function failureStatus(code: string): number {
  if (code === "UPSTREAM_ERROR" || code === "EMPTY_RESPONSE") return 502
  if (code === "CREDENTIAL_STORAGE_UNAVAILABLE") return 503
  return 400
}

export async function registerInternalInference(server: FastifyInstance, options: InternalInferenceOptions = {}): Promise<void> {
  const token = options.token ?? (() => config.internalApiKey)
  const ownerExists = options.ownerExists ?? (async (userId: string) => !!await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }))
  const provider = options.provider ?? buildOwnerProviderFacade
  await server.register(async (scope) => {
    scope.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode === 413 ? 413 : error.statusCode === 429 ? 429 : 400
      return reply.code(status).send({ error: { code: "INVALID_REQUEST", message: "The inference request could not be accepted." } })
    })
    const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
      if (!hasServiceAuthorization(request, token())) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Service authentication is required." } })
    }
    for (const mode of ["complete", "stream"] as const) {
      scope.post(`/api/internal/llm/${mode}`, { bodyLimit: BODY_LIMIT, onRequest: authorize }, async (request, reply) => {
        const parsed = internalInferenceSchema.safeParse(request.body)
        if (!parsed.success || Object.keys(request.query as object).length) {
          return reply.code(400).send({ error: errorPayload(new InferenceProviderError("INVALID_REQUEST")) })
        }
        const { userId, ...input } = parsed.data
        try {
          if (!await ownerExists(userId)) return reply.code(404).send({ error: { code: "OWNER_UNAVAILABLE", message: "The inference owner is unavailable." } })
        } catch (error) {
          return reply.code(503).send({ error: errorPayload(error) })
        }
        const controller = new AbortController()
        const completion: CompletionRequest = { ...input, signal: controller.signal }
        const disconnect = () => { if (!reply.raw.writableFinished) controller.abort() }
        reply.raw.once("close", disconnect)
        if (mode === "complete") {
          try {
            const result = resultSchema.parse(await provider(userId).complete(completion))
            const encoded = JSON.stringify(result)
            if (Buffer.byteLength(encoded) > BODY_LIMIT) throw new InferenceProviderError("UPSTREAM_ERROR")
            return reply.type("application/json").send(encoded)
          } catch (error) {
            const payload = errorPayload(error)
            return reply.code(failureStatus(payload.code)).send({ error: payload })
          } finally { reply.raw.removeListener("close", disconnect) }
        }
        const stream = new PassThrough({ highWaterMark: 64 * 1024 })
        let totalBytes = 0
        let finished = false
        const emit = (type: "chunk" | "done" | "error", data: unknown) => {
          if (controller.signal.aborted || stream.destroyed) throw new InferenceProviderError("UPSTREAM_ERROR")
          const event = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
          const size = Buffer.byteLength(event)
          if (size > STREAM_BUFFER_LIMIT || stream.readableLength + stream.writableLength + size > STREAM_BUFFER_LIMIT || totalBytes + size > STREAM_TOTAL_LIMIT) {
            throw new InferenceProviderError("UPSTREAM_ERROR")
          }
          totalBytes += size
          stream.write(event)
        }
        stream.once("close", () => {
          if (!finished) controller.abort()
          reply.raw.removeListener("close", disconnect)
        })
        reply.header("Cache-Control", "no-store").header("X-Accel-Buffering", "no").type("text/event-stream").send(stream)
        void (async () => {
          try {
            const result = await provider(userId).stream(completion, { onChunk: (chunk) => emit("chunk", chunkSchema.parse(chunk)) })
            emit("done", resultSchema.parse(result))
          } catch (error) {
            if (!controller.signal.aborted && !stream.destroyed) {
              try { emit("error", errorPayload(error)) } catch {}
            }
          } finally {
            finished = true
            controller.abort()
            stream.end()
          }
        })()
        return reply
      })
    }
  })
}
