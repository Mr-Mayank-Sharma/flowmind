import { createHash, timingSafeEqual } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { prisma } from "@flowmind/db"
import { toolRegistry } from "@flowmind/tool-system"
import { config } from "../lib/config"
import {
  ToolExecutionDeniedError,
  ToolExecutionNotFoundError,
  ToolExecutionService,
  type ToolExecutionRequest,
  type ToolExecutionResult,
} from "../services/tool-execution"
import { withOwnerWorkspace } from "../services/tenant-workspace"
import { createPrismaToolMutationRepository, ToolMutationService } from "../services/tool-mutations"
import { createPrismaToolSessionRepository, ToolSessionService } from "../services/tool-sessions"

const BODY_LIMIT = 512 * 1024
const identifier = (max: number) => z.string().min(1).max(max)
  .refine((value) => value.trim().length > 0 && !/\p{Cc}/u.test(value))

const internalToolRequestSchema = z.object({
  ownerId: identifier(128),
  toolId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
  args: z.record(z.string(), z.unknown()),
}).strict()

export interface InternalToolOptions {
  token?: () => string | undefined
  ownerExists?: (ownerId: string) => Promise<boolean>
  execute?: (request: ToolExecutionRequest) => Promise<ToolExecutionResult>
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

function failureStatus(error: unknown): number {
  if (error instanceof ToolExecutionNotFoundError) return 404
  if (error instanceof ToolExecutionDeniedError) return 403
  return 500
}

function publicFailure(error: unknown): { error: string } {
  if (error instanceof ToolExecutionDeniedError || error instanceof ToolExecutionNotFoundError) {
    return { error: error.message }
  }
  return { error: "Tool execution failed" }
}

function createDefaultExecutor(): (request: ToolExecutionRequest) => Promise<ToolExecutionResult> {
  const sessions = new ToolSessionService(createPrismaToolSessionRepository(prisma))
  const mutations = new ToolMutationService(createPrismaToolMutationRepository(prisma))
  const executor = new ToolExecutionService(sessions, toolRegistry, withOwnerWorkspace, mutations)
  return (request) => executor.execute(request)
}

export async function registerInternalTools(server: FastifyInstance, options: InternalToolOptions = {}): Promise<void> {
  const token = options.token ?? (() => config.internalApiKey)
  const ownerExists = options.ownerExists ?? (async (ownerId: string) => !!await prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } }))
  const execute = options.execute ?? createDefaultExecutor()

  await server.register(async (scope) => {
    scope.setErrorHandler((error, _request, reply) => {
      const status = error.statusCode === 413 ? 413 : 400
      return reply.code(status).send({ error: "The tool request could not be accepted." })
    })

    const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
      if (!hasServiceAuthorization(request, token())) {
        return reply.code(401).send({ error: "Service authentication is required." })
      }
    }

    scope.post("/api/internal/execute-tool", { bodyLimit: BODY_LIMIT, onRequest: authorize }, async (request, reply) => {
      if (Object.keys(request.query as object).length > 0) {
        return reply.code(400).send({ error: "Query parameters are not accepted." })
      }
      const parsed = internalToolRequestSchema.safeParse(request.body)
      if (!parsed.success) return reply.code(400).send({ error: "Invalid tool request." })

      try {
        if (!await ownerExists(parsed.data.ownerId)) {
          return reply.code(404).send({ error: "Tool owner is unavailable." })
        }
      } catch {
        return reply.code(503).send({ error: "Tool owner lookup is unavailable." })
      }

      try {
        const result = await execute({
          ownerId: parsed.data.ownerId,
          toolId: parsed.data.toolId,
          args: parsed.data.args,
          agent: "agent-runtime",
          approved: false,
        })
        return reply.send(result.result)
      } catch (error) {
        return reply.code(failureStatus(error)).send(publicFailure(error))
      }
    })
  })
}
