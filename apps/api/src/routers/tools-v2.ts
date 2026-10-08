import { z } from "zod";
import crypto from "crypto";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure } from "../middleware/trpc";
import { prisma } from "@flowmind/db";
import { toolRegistry } from "@flowmind/tool-system";
import { evaluate } from "@flowmind/permission";
import { providerRegistry } from "@flowmind/provider-registry";
import { pluginEngine } from "@flowmind/plugin-engine";
import { createTodoWriteTool } from "@flowmind/tool-system";
import { withOwnerWorkspace } from "../services/tenant-workspace";
import { ProviderCredentialError, providerCredentials, providerIdSchema, providerKeyInputSchema } from "../services/provider-credentials";
import { getDurableApprovalStore, RedisUnavailableError } from "../lib/redis";
import {
  createPrismaToolSessionRepository,
  InvalidToolSessionTtlError,
  ToolSessionClosedError,
  ToolSessionExpiredError,
  ToolSessionNotFoundError,
  ToolSessionService,
  ToolSessionVersionConflictError,
  DEFAULT_TOOL_SESSION_TTL_MS,
  MAX_TOOL_SESSION_TTL_MS,
  MIN_TOOL_SESSION_TTL_MS,
} from "../services/tool-sessions";
import {
  DESTRUCTIVE_TOOL_IDS,
  ToolExecutionDeniedError,
  ToolExecutionNotFoundError,
  ToolExecutionService,
} from "../services/tool-execution";
import { createPrismaToolMutationRepository, ToolMutationService } from "../services/tool-mutations";
import { WorkspaceSnapshotService } from "../services/workspace-snapshots";

async function providerCredentialOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof ProviderCredentialError)) throw error;
    const code = error.code === "UNKNOWN_PROVIDER" ? "NOT_FOUND"
      : error.code === "CREDENTIAL_STORAGE_UNAVAILABLE" ? "INTERNAL_SERVER_ERROR"
      : "BAD_REQUEST";
    throw new TRPCError({ code, message: error.message });
  }
}

const toolSessionService = new ToolSessionService(createPrismaToolSessionRepository(prisma));

const APPROVAL_TTL_MS = 60_000;
const toolApprovalSchema = z.object({
  userId: z.string().min(1),
  toolId: z.string().min(1),
  argsHash: z.string().min(1),
  sessionId: z.string().min(1),
  policyVersion: z.number().int().min(1),
});
type ToolApproval = z.infer<typeof toolApprovalSchema>;
const durableApprovalStore = getDurableApprovalStore();
const toolMutationService = new ToolMutationService(createPrismaToolMutationRepository(prisma));
const toolExecutionService = new ToolExecutionService(toolSessionService, toolRegistry, withOwnerWorkspace, toolMutationService);

const lspFileInput = z.object({ filePath: z.string().min(1).max(4_096) });
const lspPositionInput = lspFileInput.extend({
  line: z.number().int().min(0).max(1_000_000),
  column: z.number().int().min(0).max(1_000_000),
});

async function rejectUnscopedLsp(ownerId: string, filePath: string): Promise<never> {
  return withOwnerWorkspace(ownerId, async (workspace) => {
    try {
      workspace.relativePath(filePath);
    } catch {
      throw new TRPCError({ code: "BAD_REQUEST", message: "LSP paths must be owner-relative" });
    }
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "LSP is unavailable until an owner-scoped language-server sandbox is configured",
    });
  });
}

function hashToolArgs(args: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(canonicalize(args)).digest("hex");
}

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "undefined") return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function approvalKey(token: string): string {
  return `flowmind:tool-approval:${token}`;
}

function isMatchingApproval(
  approval: ToolApproval,
  userId: string,
  toolId: string,
  args: Record<string, unknown>,
  sessionId: string,
  policyVersion: number,
): boolean {
  return approval.userId === userId
    && approval.toolId === toolId
    && approval.argsHash === hashToolArgs(args)
    && approval.sessionId === sessionId
    && approval.policyVersion === policyVersion;
}

async function consumeToolApproval(
  userId: string,
  toolId: string,
  args: Record<string, unknown>,
  sessionId: string,
  policyVersion: number,
  token: string,
): Promise<boolean> {
  const serializedApproval = await durableApprovalStore.consume(approvalKey(token));
  if (!serializedApproval) return false;

  let parsedApproval: unknown;
  try {
    parsedApproval = JSON.parse(serializedApproval);
  } catch {
    return false;
  }
  const approval = toolApprovalSchema.safeParse(parsedApproval);
  return approval.success && isMatchingApproval(approval.data, userId, toolId, args, sessionId, policyVersion);
}

function throwToolSessionError(error: unknown): never {
  if (error instanceof ToolSessionNotFoundError) {
    throw new TRPCError({ code: "NOT_FOUND", message: error.message });
  }
  if (error instanceof ToolSessionExpiredError || error instanceof ToolSessionClosedError) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
  }
  if (error instanceof ToolSessionVersionConflictError) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  if (error instanceof InvalidToolSessionTtlError) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
  }
  throw error;
}

async function isAdmin(ctx: { userId: string | null }): Promise<boolean> {
  if (!ctx.userId) return false
  const user = await prisma.user.findUnique({ where: { id: ctx.userId }, select: { role: true } })
  return user?.role === "SUPER_ADMIN" || user?.role === "ADMIN"
}

export const toolsV2Router = router({

  // --- Tool Registry ---
  listTools: protectedProcedure
    .query(async () => {
      return toolRegistry.all().map((t) => ({
        id: t.id,
        description: t.description,
        parameters: t.parameters,
        jsonSchema: t.jsonSchema,
      }));
    }),

  getTool: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const tool = toolRegistry.get(input.id);
      if (!tool) throw new TRPCError({ code: "NOT_FOUND", message: "Tool not found" });
      return {
        id: tool.id,
        description: tool.description,
        parameters: tool.parameters,
        jsonSchema: tool.jsonSchema,
      };
    }),

  approveToolExecution: protectedProcedure
    .input(z.object({
      toolId: z.string(),
      args: z.record(z.unknown()),
      sessionId: z.string().min(1).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
       const tool = toolRegistry.get(input.toolId);
       if (!tool) throw new TRPCError({ code: "NOT_FOUND", message: `Tool ${input.toolId} not found` });
       if (!DESTRUCTIVE_TOOL_IDS.has(input.toolId)) return { approved: true, token: "", sessionId: input.sessionId };

       let toolSession;
       try {
         toolSession = input.sessionId
           ? await toolSessionService.requireActive(ctx.userId!, input.sessionId)
           : await toolSessionService.create(ctx.userId!);
       } catch (error) {
         throwToolSessionError(error);
       }
       let permissionState;
       try {
         permissionState = await toolSessionService.getPermissionState(ctx.userId!);
       } catch (error) {
         throwToolSessionError(error);
       }

       const token = crypto.randomUUID();
       try {
         await durableApprovalStore.put(approvalKey(token), JSON.stringify({
           userId: ctx.userId!,
           toolId: input.toolId,
           argsHash: hashToolArgs(input.args),
           sessionId: toolSession.id,
           policyVersion: permissionState.version,
         } satisfies ToolApproval), APPROVAL_TTL_MS);
       } catch (error) {
         if (!(error instanceof RedisUnavailableError)) throw error;
         throw new TRPCError({
           code: "INTERNAL_SERVER_ERROR",
           message: "Approval service unavailable; destructive execution is blocked",
         });
       }
       return { approved: true, token, sessionId: toolSession.id };
     }),

  executeTool: protectedProcedure
    .input(z.object({
       toolId: z.string(),
       args: z.record(z.unknown()),
       sessionId: z.string().optional(),
       autoApprove: z.boolean().default(false),
       approvalToken: z.string().min(1).optional(),
     }))
    .mutation(async ({ input, ctx }) => {
      const tool = toolRegistry.get(input.toolId);
      if (!tool) throw new TRPCError({ code: "NOT_FOUND", message: `Tool ${input.toolId} not found` });

       const isDestructive = DESTRUCTIVE_TOOL_IDS.has(input.toolId);
       let approved = false;
       let toolSession;
       if (isDestructive && input.autoApprove) {
         if (!input.approvalToken) {
           throw new TRPCError({
             code: "FORBIDDEN",
              message: `Tool ${input.toolId} requires a one-use approval token before executing.`,
            });
          }
          if (!input.sessionId) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: `Tool ${input.toolId} approval must be bound to an active tool session.`,
            });
          }
          try {
            toolSession = await toolSessionService.requireActive(ctx.userId!, input.sessionId);
          } catch (error) {
            throwToolSessionError(error);
          }
          let permissionState;
          try {
            permissionState = await toolSessionService.getPermissionState(ctx.userId!);
          } catch (error) {
            throwToolSessionError(error);
          }
          try {
            approved = await consumeToolApproval(
              ctx.userId!,
              input.toolId,
              input.args,
              toolSession.id,
              permissionState.version,
              input.approvalToken,
            );
         } catch (error) {
           if (!(error instanceof RedisUnavailableError)) throw error;
           throw new TRPCError({
             code: "INTERNAL_SERVER_ERROR",
             message: "Approval service unavailable; destructive execution is blocked",
           });
         }
         if (!approved) {
           throw new TRPCError({
            code: "FORBIDDEN",
            message: `Tool ${input.toolId} modifies the filesystem or runs commands. No server-side approval found; request approval before executing.`,
          });
        }
      } else if (isDestructive) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `Tool ${input.toolId} modifies the filesystem or runs commands. Confirm execution to continue.`,
        });
      }

       toolSession ??= await (async () => {
         try {
           return input.sessionId
             ? await toolSessionService.requireActive(ctx.userId!, input.sessionId)
             : await toolSessionService.create(ctx.userId!);
         } catch (error) {
           throwToolSessionError(error);
         }
       })();
      try {
        const execution = await toolExecutionService.execute({
          ownerId: ctx.userId!,
          toolId: input.toolId,
          args: input.args,
          sessionId: toolSession.id,
          approved,
        });
         return { ...execution.result, sessionId: execution.session.id };
      } catch (error) {
        if (error instanceof ToolExecutionNotFoundError) {
          throw new TRPCError({ code: "NOT_FOUND", message: error.message });
        }
        if (error instanceof ToolExecutionDeniedError) {
          throw new TRPCError({ code: "FORBIDDEN", message: error.message });
        }
        throw error;
      }
    }),

  // --- Permission System ---
  getPermissionRules: protectedProcedure
    .query(async ({ ctx }) => {
      try {
        const state = await toolSessionService.getPermissionState(ctx.userId!);
        return { rules: state.rules, evaluated: state.rules, version: state.version };
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  updatePermissionRules: protectedProcedure
    .input(z.object({
      version: z.number().int().min(1),
      rules: z.array(z.object({
        permission: z.string().min(1),
        pattern: z.string().min(1),
        action: z.enum(["allow", "deny", "ask"]),
      })),
    }))
    .mutation(async ({ input, ctx }) => {
      try {
        const state = await toolSessionService.updatePermissionState(ctx.userId!, input.version, input.rules);
        return { success: true, rules: state.rules, version: state.version };
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  evaluatePermission: protectedProcedure
    .input(z.object({
      permission: z.string(),
      pattern: z.string(),
    }))
    .query(async ({ input, ctx }) => {
      try {
        const state = await toolSessionService.getPermissionState(ctx.userId!);
        return evaluate(input.permission, input.pattern, state.rules);
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  createToolSession: protectedProcedure
    .input(z.object({ ttlMs: z.number().int().min(MIN_TOOL_SESSION_TTL_MS).max(MAX_TOOL_SESSION_TTL_MS).optional() }))
    .mutation(async ({ input, ctx }) => {
      try {
        return await toolSessionService.create(ctx.userId!, input.ttlMs ?? DEFAULT_TOOL_SESSION_TTL_MS);
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  getToolSession: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .query(async ({ input, ctx }) => {
      try {
        return await toolSessionService.get(ctx.userId!, input.sessionId);
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  closeToolSession: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      try {
        return await toolSessionService.close(ctx.userId!, input.sessionId);
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  // --- LSP Integration ---
  lspOpenFile: protectedProcedure
    .input(lspFileInput)
    .mutation(({ input, ctx }) => rejectUnscopedLsp(ctx.userId!, input.filePath)),

  lspGoToDefinition: protectedProcedure
    .input(lspPositionInput)
    .query(({ input, ctx }) => rejectUnscopedLsp(ctx.userId!, input.filePath)),

  lspFindReferences: protectedProcedure
    .input(lspPositionInput)
    .query(({ input, ctx }) => rejectUnscopedLsp(ctx.userId!, input.filePath)),

  lspGetHover: protectedProcedure
    .input(lspPositionInput)
    .query(({ input, ctx }) => rejectUnscopedLsp(ctx.userId!, input.filePath)),

  lspGetDiagnostics: protectedProcedure
    .input(lspFileInput)
    .query(({ input, ctx }) => rejectUnscopedLsp(ctx.userId!, input.filePath)),

  // --- Snapshot System ---
  snapshotCreate: protectedProcedure
    .input(z.object({ filePath: z.string(), description: z.string().optional() }))
    .mutation(async ({ input, ctx }) => withOwnerWorkspace(ctx.userId!, async (workspace) => {
      const id = await new WorkspaceSnapshotService(workspace).track(input.filePath, input.description);
      return { id };
    })),

  snapshotRevert: protectedProcedure
    .mutation(async ({ ctx }) => withOwnerWorkspace(ctx.userId!, async (workspace) => {
      await new WorkspaceSnapshotService(workspace).revert();
      return { success: true };
    })),

  snapshotRestore: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => withOwnerWorkspace(ctx.userId!, async (workspace) => {
      await new WorkspaceSnapshotService(workspace).restore(input.id);
      return { success: true };
    })),

  snapshotDiff: protectedProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ input, ctx }) => withOwnerWorkspace(ctx.userId!, async (workspace) => {
      return new WorkspaceSnapshotService(workspace).diff(input.filePath);
    })),

  snapshotHistory: protectedProcedure
    .input(z.object({ filePath: z.string().optional() }))
    .query(async ({ input, ctx }) => withOwnerWorkspace(ctx.userId!, async (workspace) => {
      return new WorkspaceSnapshotService(workspace).getHistory(input.filePath);
    })),

  // --- Session Engine ---
  sessionCompact: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      try {
        const session = await toolSessionService.requireActive(ctx.userId!, input.sessionId);
         const result = await toolSessionService.compact(ctx.userId!, session.id);
        return { ...result, sessionId: session.id };
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  sessionGetMessages: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .query(async ({ input, ctx }) => {
      try {
        const session = await toolSessionService.requireActive(ctx.userId!, input.sessionId);
         return toolSessionService.getMessages(ctx.userId!, session.id);
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  sessionEstimateTokens: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .query(async ({ input, ctx }) => {
      try {
        const session = await toolSessionService.requireActive(ctx.userId!, input.sessionId);
         return { tokens: await toolSessionService.estimateTokens(ctx.userId!, session.id) };
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  sessionClear: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      try {
        const session = await toolSessionService.requireActive(ctx.userId!, input.sessionId);
         await toolSessionService.clearEvents(ctx.userId!, session.id);
        return { success: true, sessionId: session.id };
      } catch (error) {
        throwToolSessionError(error);
      }
    }),

  // --- Provider Registry ---
  listProviders: protectedProcedure
    .query(async () => {
      return providerRegistry.getProviders().map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        authType: p.authType,
        website: p.website,
        modelCount: p.models.length,
      }));
    }),

  listModels: protectedProcedure
    .input(z.object({ providerId: z.string().optional() }).optional())
    .query(async ({ input }) => {
      return providerRegistry.getModels(input?.providerId);
    }),

  searchModels: protectedProcedure
    .input(z.object({ query: z.string() }))
    .query(async ({ input }) => {
      return providerRegistry.searchModels(input.query);
    }),

  getModel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const model = providerRegistry.getModel(input.id);
      if (!model) throw new TRPCError({ code: "NOT_FOUND" });
      return model;
    }),

  setProviderKey: protectedProcedure
    .input(providerKeyInputSchema)
    .mutation(({ input, ctx }) => providerCredentialOperation(async () => {
      await providerCredentials.save(ctx.userId!, input.providerId, input.apiKey)
      return { success: true }
    })),

  removeProviderKey: protectedProcedure
    .input(z.object({ providerId: providerIdSchema }).strict())
    .mutation(({ input, ctx }) => providerCredentialOperation(async () => {
      await providerCredentials.remove(ctx.userId!, input.providerId)
      return { success: true }
    })),

  getProviderKeys: protectedProcedure
    .query(({ ctx }) => providerCredentialOperation(() => providerCredentials.status(ctx.userId!))),

  // --- Plugin Engine ---
  listPlugins: protectedProcedure
    .query(async () => {
      return pluginEngine.getPlugins().map((p) => ({
        name: p.name,
        description: p.description,
        toolCount: Object.keys(p.tool ?? {}).length,
      }));
    }),

  loadPluginDir: protectedProcedure
    .input(z.object({ dir: z.string() }))
    .mutation(async ({ input, ctx }) => {
      if (!(await isAdmin(ctx))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can load plugins" });
      }
      await pluginEngine.loadFromDir(input.dir);
      return { success: true };
    }),

  // --- Todo System ---
  updateTodos: protectedProcedure
    .input(z.object({
      todos: z.array(z.object({
        content: z.string(),
        status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
        priority: z.enum(["high", "medium", "low"]),
      })),
    }))
    .mutation(async ({ input, ctx }) => {
      const todoTool = createTodoWriteTool();
      const toolDef = todoTool.init();
      const result = await withOwnerWorkspace(ctx.userId!, async (workspace) => toolDef.execute({ todos: input.todos }, {
        ownerId: ctx.userId!,
        workspace,
        sessionId: "api",
        messageId: `msg_${Date.now()}`,
        agent: "user",
        async ask() {},
        metadata() {},
      }));
      return result;
    }),
});

export type ToolsV2Router = typeof toolsV2Router;
