import { z } from "zod"
import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../middleware/trpc"
import { config } from "../lib/config"

const AGENT_RUNTIME_URL = config.agentRuntimeUrl

async function callAgentRuntime(path: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${AGENT_RUNTIME_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.internalApiKey ? { "x-internal-token": config.internalApiKey } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`Agent runtime returned ${res.status}`)
  return res.json()
}

function serialize(v: unknown): unknown {
  if (typeof v === "bigint") return Number(v)
  if (Array.isArray(v)) return v.map(serialize)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) {
      out[k] = serialize(val)
    }
    return out
  }
  return v
}

async function refreshKnowledgeBase(client: typeof import("@flowmind/db").prisma, kbId: string): Promise<void> {
  const documents = await client.knowledgeDocument.findMany({ where: { kbId }, select: { status: true, chunks: true, size: true } })
  const hasError = documents.some((document) => document.status === "ERROR")
  const isReady = documents.length === 0 || documents.every((document) => document.status === "INDEXED")
  await client.knowledgeBase.update({
    where: { id: kbId },
    data: {
      totalDocs: documents.length,
      totalChunks: documents.reduce((total, document) => total + document.chunks, 0),
      totalSize: documents.reduce((total, document) => total + document.size, 0),
      status: hasError ? "ERROR" : isReady ? "READY" : "INDEXING",
    },
  })
}

export const knowledgeRouter = router({
  list: protectedProcedure
    .query(async ({ ctx }) => {
      const res = await ctx.prisma.knowledgeBase.findMany({
        where: { userId: ctx.userId ?? undefined },
        orderBy: { updatedAt: "desc" },
      })
      return serialize(res) as typeof res
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const kb = await ctx.prisma.knowledgeBase.findUnique({
        where: { id: input.id },
        include: { documents: { orderBy: { createdAt: "desc" } } },
      })
      if (!kb || kb.userId !== ctx.userId) {
        throw new TRPCError({ code: "NOT_FOUND" })
      }
      return serialize(kb) as typeof kb
    }),

  create: protectedProcedure
    .input(z.object({
      name: z.string().trim().min(1).max(200),
      description: z.string().max(2000).optional(),
      model: z.string().default("nomic-embed-text"),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await ctx.prisma.knowledgeBase.create({
        data: { ...input, userId: ctx.userId! },
      })
      return serialize(res) as typeof res
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const kb = await ctx.prisma.knowledgeBase.findFirst({
        where: { id: input.id, userId: ctx.userId },
        include: { documents: { select: { id: true } } },
      })
      if (!kb) throw new TRPCError({ code: "NOT_FOUND" })
      for (const document of kb.documents) {
        try {
          await callAgentRuntime("/knowledge/delete", { user_id: ctx.userId!, doc_id: document.id, content: "" })
        } catch {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Knowledge runtime cleanup failed; the knowledge base was not deleted" })
        }
      }
      await ctx.prisma.knowledgeBase.delete({ where: { id: kb.id } })
      return { success: true }
    }),

  uploadDocument: protectedProcedure
    .input(z.object({
      kbId: z.string(),
      name: z.string().trim().min(1).max(256),
      type: z.enum(["PDF", "TXT", "MD", "CSV", "JSON"]),
      content: z.string().min(1).max(50_000).refine(
        value => value.trim().length > 0 && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= 50_000,
        "Provide nonempty UTF-8 text without binary data, at most 50,000 bytes",
      ),
    }))
    .mutation(async ({ input, ctx }) => {
      if (input.type === "PDF") throw new TRPCError({ code: "BAD_REQUEST", message: "Convert PDF files to UTF-8 text or Markdown before uploading" })
      if (input.type === "JSON") {
        try { JSON.parse(input.content) } catch { throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid JSON document" }) }
      }
      const kb = await ctx.prisma.knowledgeBase.findUnique({ where: { id: input.kbId } })
      if (!kb || kb.userId !== ctx.userId) throw new TRPCError({ code: "NOT_FOUND" })

      const size = Buffer.byteLength(input.content, "utf8")
      const doc = await ctx.prisma.knowledgeDocument.create({
        data: { kbId: input.kbId, name: input.name, type: input.type, size, content: input.content, status: "INDEXING" },
      })

      try {
        const result = z.object({ indexed: z.literal(true), chunks: z.number().int().positive() }).parse(await callAgentRuntime("/knowledge/index", {
          user_id: ctx.userId!, doc_id: doc.id, content: input.content,
          metadata: { name: input.name, type: input.type, kbId: input.kbId },
        }))
        const indexed = await ctx.prisma.knowledgeDocument.update({
          where: { id: doc.id }, data: { status: "INDEXED", chunks: result.chunks },
        })
        await refreshKnowledgeBase(ctx.prisma, input.kbId)
        return serialize(indexed) as typeof indexed
      } catch (error) {
        ctx.req.log.error({ err: error, docId: doc.id }, "Embedding indexing failed")
        const failed = await ctx.prisma.knowledgeDocument.update({ where: { id: doc.id }, data: { status: "ERROR" } })
        await refreshKnowledgeBase(ctx.prisma, input.kbId)
        return serialize(failed) as typeof failed
      }
    }),

  deleteDocument: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const doc = await ctx.prisma.knowledgeDocument.findUnique({ where: { id: input.id }, include: { kb: true } })
      if (!doc || doc.kb.userId !== ctx.userId) throw new TRPCError({ code: "NOT_FOUND" })

      try {
        await callAgentRuntime("/knowledge/delete", { user_id: ctx.userId!, doc_id: input.id, content: "" })
      } catch {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Knowledge runtime cleanup failed; the document was not deleted" })
      }
      await ctx.prisma.knowledgeDocument.delete({ where: { id: input.id } })
      await refreshKnowledgeBase(ctx.prisma, doc.kbId)
      return { success: true }
    }),

  search: protectedProcedure
    .input(z.object({ query: z.string().trim().min(1).max(5000), topK: z.number().int().min(1).max(20).default(5) }))
    .query(async ({ input, ctx }) => {
      try {
        const vectorResult = z.array(z.object({
          id: z.string(), content: z.string(), score: z.number(),
          metadata: z.object({ kbId: z.string().optional(), name: z.string().optional() }).optional(),
        })).parse(await callAgentRuntime("/knowledge/search", {
          user_id: ctx.userId!,
          query: input.query,
          top_k: input.topK,
        }))
        const owned = await ctx.prisma.knowledgeDocument.findMany({
          where: { id: { in: vectorResult.map(result => result.id) }, kb: { userId: ctx.userId } },
          select: { id: true },
        })
        const ownedIds = new Set(owned.map(document => document.id))
        return vectorResult.filter(result => ownedIds.has(result.id)).map((r) => ({
          id: r.id,
          content: r.content,
          kb: r.metadata?.kbId ?? "",
          score: r.score,
          doc: r.metadata?.name ?? "",
        }))
      } catch {
        const kbs = await ctx.prisma.knowledgeBase.findMany({
          where: { userId: ctx.userId ?? undefined },
          include: {
            documents: {
              where: {
                OR: [
                  { name: { contains: input.query, mode: "insensitive" } },
                  { content: { contains: input.query, mode: "insensitive" } },
                ],
              },
              take: 10,
            },
          },
        })

        const results: {
          id: string
          content: string
          kb: string
          score: number
          doc: string
        }[] = []

        for (const kb of kbs) {
          for (const doc of kb.documents) {
            const snippet = doc.content
              ? extractSnippet(doc.content, input.query)
              : doc.name
            results.push({
              id: doc.id,
              content: snippet,
              kb: kb.name,
              score: doc.content?.toLowerCase().includes(input.query.toLowerCase()) ? 0.9 : 0.7,
              doc: doc.name,
            })
          }
        }

        return results.slice(0, input.topK)
      }
    }),
})

function extractSnippet(content: string, query: string, contextChars = 80): string {
  const idx = content.toLowerCase().indexOf(query.toLowerCase())
  if (idx === -1) return content.slice(0, 200)
  const start = Math.max(0, idx - contextChars)
  const end = Math.min(content.length, idx + query.length + contextChars)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < content.length ? "..." : ""
  return `${prefix}${content.slice(start, end)}${suffix}`
}
