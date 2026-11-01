import { z } from "zod"
import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../middleware/trpc"
import { chatService } from "../services"
import { MessageRole } from "@flowmind/shared"
import { getSessionEmitter, cleanupSessionEmitter } from "../services/session-emitters"
import { inferenceModelSchema } from "../lib/llm-factory"
import { providerIdSchema } from "../services/provider-credentials"
import { acquireChatGeneration, releaseChatGeneration, reserveChatSessionDeletion } from "../services/active-chat-generations"

export const chatRouter = router({
  sendMessage: protectedProcedure
    .input(z.object({
      sessionId: z.string(),
      content: z.string(),
      files: z.array(z.object({ url: z.string(), type: z.string() })).optional(),
      model: inferenceModelSchema.optional(),
      provider: providerIdSchema.optional(),
      tools: z.array(z.string()).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const session = await ctx.prisma.session.findUnique({
        where: { id: input.sessionId },
      })
      if (!session || session.userId !== ctx.userId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" })
      }

      if (!acquireChatGeneration(input.sessionId)) {
        throw new TRPCError({ code: "CONFLICT", message: "A response is already being generated for this session" })
      }

      try {
        const saveMessage = (role: MessageRole, content: string, options?: { error?: boolean }) =>
          ctx.prisma.message.create({
            data: { sessionId: input.sessionId, role, content, error: options?.error ?? false },
          })

        const emitter = getSessionEmitter(input.sessionId)
        emitter.clearBuffer()

        const result = await chatService.sendMessageWithAgentLoop(
          { ...input, userId: ctx.userId },
          saveMessage,
          {
            onStep: (step) => emitter.emit("step", step),
            onDone: (result) => emitter.emit("done", result),
            onError: (error) => emitter.emit("error", error),
          },
        )

        await ctx.prisma.session.update({
          where: { id: input.sessionId },
          data: { updatedAt: new Date() },
        })

        return {
          message: result.message,
          streamUrl: `/api/chat/stream/${input.sessionId}`,
          iterations: result.iterations,
          toolCallCount: result.steps.filter((s) => s.type === "tool_call").length,
        }
      } finally {
        releaseChatGeneration(input.sessionId)
      }
    }),

  getSessions: protectedProcedure
    .input(z.object({ cursor: z.string().optional(), limit: z.number().default(20) }))
    .query(async ({ input, ctx }) => {
      const sessions = await ctx.prisma.session.findMany({
        where: { userId: ctx.userId ?? undefined },
        orderBy: { updatedAt: "desc" },
        take: input.limit + 1,
        cursor: input.cursor ? { id: input.cursor } : undefined,
        select: { id: true, title: true, createdAt: true, updatedAt: true },
      })

      let nextCursor: string | undefined
      if (sessions.length > input.limit) {
        sessions.pop()
        nextCursor = sessions[sessions.length - 1]?.id
      }

      return { sessions, nextCursor }
    }),

  getSession: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const session = await ctx.prisma.session.findUnique({
        where: { id: input.id },
        include: { messages: { orderBy: { createdAt: "asc" } } },
      })
      if (!session || session.userId !== ctx.userId) {
        throw new TRPCError({ code: "NOT_FOUND" })
      }
      return session
    }),

  createSession: protectedProcedure
    .input(z.object({ title: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      return ctx.prisma.session.create({
        data: { userId: ctx.userId!, title: input.title || "New Chat" },
      })
    }),

  deleteSession: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      if (!reserveChatSessionDeletion(input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "Cannot delete a session while a response is being generated" })
      }
      try {
        const deleted = await ctx.prisma.session.deleteMany({
          where: { id: input.id, userId: ctx.userId ?? undefined },
        })
        if (deleted.count !== 1) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Session not found" })
        }
        cleanupSessionEmitter(input.id)
        return { success: true }
      } finally {
        releaseChatGeneration(input.id)
      }
    }),

  searchSessions: protectedProcedure
    .input(z.object({ query: z.string(), limit: z.number().default(10) }))
    .query(async ({ input, ctx }) => {
      return ctx.prisma.session.findMany({
        where: {
          userId: ctx.userId ?? undefined,
          title: { contains: input.query, mode: "insensitive" },
        },
        take: input.limit,
        orderBy: { updatedAt: "desc" },
      })
    }),
})
