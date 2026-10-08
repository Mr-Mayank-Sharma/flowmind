import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionEngineMock {
    addMessage = vi.fn();
    getMessages = vi.fn(() => []);
    estimateTokens = vi.fn(() => 0);
    compact = vi.fn(async () => ({}));
    clear = vi.fn();
  }
  class SnapshotManagerMock {}
  return {
    prisma: {
      user: { findUnique: vi.fn() },
      orgSubscription: { findUnique: vi.fn() },
      orgMember: { findUnique: vi.fn() },
      session: { count: vi.fn() },
      pipeline: { count: vi.fn() },
      subscription: { findUnique: vi.fn() },
      providerCredential: { upsert: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn(), findUnique: vi.fn() },
      toolSession: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
      toolSessionEvent: { create: vi.fn(), createMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
      toolPermissionPolicy: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
      toolMutationLease: { upsert: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
      toolMutationJournal: { create: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
      $transaction: vi.fn(async (callback: (client: unknown) => unknown) => callback(mocks.prisma)),
    },
    toolSessions: new Map<string, { id: string; ownerId: string; status: string; expiresAt: Date; closedAt: Date | null; createdAt: Date; updatedAt: Date }>(),
    toolRegistry: { all: vi.fn(), get: vi.fn() },
    evaluate: vi.fn(),
    lspManager: {},
    SessionEngine: SessionEngineMock,
    SnapshotManager: SnapshotManagerMock,
    providerRegistry: {
      getProviders: vi.fn(),
      getModels: vi.fn(),
      searchModels: vi.fn(),
      getModel: vi.fn(),
      getProvider: vi.fn(),
    },
    pluginEngine: { getPlugins: vi.fn(), loadFromDir: vi.fn() },
    createTodoWriteTool: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn(),
    approvalStore: {
      values: new Map<string, string>(),
      put: vi.fn(async (key: string, value: string) => {
        mocks.approvalStore.values.set(key, value);
      }),
      consume: vi.fn(async (key: string) => {
        const value = mocks.approvalStore.values.get(key) ?? null;
        mocks.approvalStore.values.delete(key);
        return value;
      }),
    },
    stateStore: { incr: vi.fn(async () => 1) },
  };
});

vi.mock("@flowmind/db", () => ({ prisma: mocks.prisma }));
vi.mock("@flowmind/tool-system", () => ({
  toolRegistry: mocks.toolRegistry,
  createTodoWriteTool: mocks.createTodoWriteTool,
}));
vi.mock("@flowmind/permission", () => ({
  evaluate: mocks.evaluate,
  parseRuleset: (rules: unknown) => Array.isArray(rules) ? rules : [],
}));
vi.mock("@flowmind/lsp", () => ({ lspManager: mocks.lspManager }));
vi.mock("@flowmind/snapshot", () => ({ SnapshotManager: mocks.SnapshotManager }));
vi.mock("@flowmind/session-engine", () => ({ SessionEngine: mocks.SessionEngine }));
vi.mock("@flowmind/provider-registry", async (importOriginal) => ({
  ...await importOriginal<typeof import("@flowmind/provider-registry")>(),
  providerRegistry: mocks.providerRegistry,
}));
vi.mock("../lib/config", () => ({ config: { allowOperatorInferenceFallback: false } }));
vi.mock("@flowmind/plugin-engine", () => ({ pluginEngine: mocks.pluginEngine }));
vi.mock("../lib/crypto", () => ({ encrypt: mocks.encrypt, decrypt: mocks.decrypt }));
vi.mock("../lib/redis", () => ({
  getStateStore: () => mocks.stateStore,
  getDurableApprovalStore: () => mocks.approvalStore,
  RedisUnavailableError: class RedisUnavailableError extends Error {},
}));

import { toolsV2Router } from "../routers/tools-v2";
import { RedisUnavailableError } from "../lib/redis";

function makeCtx(userId: string | null = "user-1") {
  return {
    prisma: mocks.prisma,
    userId,
    hostClient: null,
    req: { method: "POST", headers: {} },
    res: {},
  } as never as Parameters<typeof toolsV2Router.createCaller>[0];
}

function makeTool(id: string) {
  return {
    id,
    description: `tool ${id}`,
    parameters: {},
    jsonSchema: {},
    execute: vi.fn().mockResolvedValue({ output: `ran ${id}` }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.approvalStore.values.clear();
  mocks.prisma.user.findUnique.mockResolvedValue({ id: "user-1", tier: "FREE", orgId: null, role: "USER" });
  mocks.prisma.orgSubscription.findUnique.mockResolvedValue(null);
  mocks.prisma.session.count.mockResolvedValue(0);
  mocks.prisma.pipeline.count.mockResolvedValue(0);
  mocks.toolSessions.clear();
  mocks.prisma.toolSession.create.mockImplementation(async ({ data }: { data: { ownerId: string; expiresAt: Date } }) => {
    const session = {
      id: `tool-session-${data.ownerId}-${mocks.toolSessions.size + 1}`,
      ownerId: data.ownerId,
      status: "ACTIVE",
      expiresAt: data.expiresAt,
      closedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mocks.toolSessions.set(session.id, session);
    return session;
  });
  mocks.prisma.toolSession.findFirst.mockImplementation(async ({ where }: { where: { id: string; ownerId: string } }) => {
    const session = mocks.toolSessions.get(where.id);
    return session?.ownerId === where.ownerId ? session : null;
  });
  mocks.prisma.toolSession.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.toolPermissionPolicy.findUnique.mockResolvedValue(null);
  mocks.prisma.toolPermissionPolicy.create.mockImplementation(async ({ data }: { data: { ownerId: string; rules: unknown } }) => ({
    id: `tool-policy-${data.ownerId}`,
    ownerId: data.ownerId,
    version: 1,
    rules: data.rules,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  mocks.prisma.toolPermissionPolicy.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.toolSessionEvent.create.mockImplementation(async ({ data }: { data: { sessionId: string; type: string; data: unknown } }) => ({
    id: 1,
    ...data,
    createdAt: new Date(),
  }));
  mocks.prisma.toolSessionEvent.createMany.mockResolvedValue({ count: 0 });
  mocks.prisma.toolSessionEvent.findMany.mockResolvedValue([]);
  mocks.prisma.toolSessionEvent.deleteMany.mockResolvedValue({ count: 0 });
  mocks.prisma.toolMutationLease.upsert.mockResolvedValue({});
  const lease = {
    id: "mutation-lease-1",
    ownerId: "todo-owner",
    sessionId: "tool-session-todo-owner-1",
    scope: ".flowmind/todos/test",
    status: "ACTIVE",
    expiresAt: new Date(Date.now() + 60_000),
    releasedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  mocks.prisma.toolMutationLease.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.toolMutationLease.findUnique.mockResolvedValue(lease);
  mocks.prisma.toolMutationJournal.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "mutation-journal-1",
    ...data,
    status: "OPEN",
    afterHash: null,
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    lease,
  }));
  mocks.prisma.toolMutationJournal.findMany.mockResolvedValue([]);
  mocks.prisma.toolMutationJournal.updateMany.mockResolvedValue({ count: 1 });
});

describe("toolsV2Router provider credential boundaries", () => {
  beforeEach(() => {
    const providers = [
      { id: "openai", authType: "api_key" },
      { id: "ollama", authType: "none" },
      { id: "github-copilot", authType: "oauth" },
    ];
    mocks.providerRegistry.getProviders.mockReturnValue(providers);
    mocks.providerRegistry.getProvider.mockImplementation((id: string) => providers.find((row) => row.id === id));
    mocks.encrypt.mockImplementation((value: string) => `encrypted:${value}`);
    mocks.decrypt.mockImplementation((value: string) => value.replace(/^encrypted:/, ""));
    mocks.prisma.providerCredential.findMany.mockResolvedValue([]);
    mocks.prisma.providerCredential.deleteMany.mockResolvedValue({ count: 0 });
  });

  it("binds save/delete to the authenticated actor without global key mutation", async () => {
    const caller = toolsV2Router.createCaller(makeCtx("provider-owner"));
    await caller.setProviderKey({ providerId: "openai", apiKey: "personal-A" });
    expect(mocks.prisma.providerCredential.upsert).toHaveBeenCalledWith({
      where: { userId_provider: { userId: "provider-owner", provider: "openai" } },
      create: { userId: "provider-owner", provider: "openai", encryptedValue: "encrypted:personal-A" },
      update: { encryptedValue: "encrypted:personal-A" },
    });
    await caller.removeProviderKey({ providerId: "openai" });
    expect(mocks.prisma.providerCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: "provider-owner", provider: "openai" },
    });
    expect(mocks.providerRegistry).not.toHaveProperty("setApiKey");
  });

  it("rejects owner spoofing, invalid keys and OAuth/local provider writes", async () => {
    const caller = toolsV2Router.createCaller(makeCtx("provider-invalid"));
    for (const input of [
      { providerId: "openai", apiKey: "secret", userId: "other-user" },
      { providerId: "openai", apiKey: "secret\n" },
      { providerId: "openai", apiKey: " " },
      { providerId: "ollama", apiKey: "secret" },
      { providerId: "github-copilot", apiKey: "secret" },
    ]) {
      await expect(caller.setProviderKey(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(mocks.prisma.providerCredential.upsert).not.toHaveBeenCalled();
  });

  it("reads status only for the actor and never seeds or consults global keys", async () => {
    mocks.prisma.providerCredential.findMany.mockResolvedValue([{ provider: "openai", encryptedValue: "encrypted:personal-A" }]);
    const status = await toolsV2Router.createCaller(makeCtx("provider-reader")).getProviderKeys();
    expect(status.find((row) => row.providerId === "openai")).toMatchObject({
      source: "personal", personalState: "configured", hasKey: true,
    });
    expect(mocks.prisma.providerCredential.findMany).toHaveBeenCalledWith({
      where: { userId: "provider-reader", provider: { in: ["openai"] } },
      select: { provider: true, encryptedValue: true },
    });
    expect(JSON.stringify(status)).not.toContain("personal-A");
    expect(mocks.providerRegistry).not.toHaveProperty("getApiKey");
    expect(mocks.providerRegistry).not.toHaveProperty("setApiKey");
  });

  it("keeps all provider key operations protected", async () => {
    const caller = toolsV2Router.createCaller(makeCtx(null));
    await expect(caller.getProviderKeys()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller.setProviderKey({ providerId: "openai", apiKey: "secret" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller.removeProviderKey({ providerId: "openai" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(mocks.prisma.providerCredential.upsert).not.toHaveBeenCalled();
  });
});

describe("toolsV2Router.executeTool approval gate", () => {
  it("FORBIDDEN when a destructive tool requests autoApprove with no server-side approval", async () => {
    const bashTool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "bash" ? bashTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());

    await expect(
      caller.executeTool({ toolId: "bash", args: { cmd: "rm -rf /" }, autoApprove: true }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("one-use approval token"),
    });
    expect(bashTool.execute).not.toHaveBeenCalled();
  });

  it("FORBIDDEN for a destructive tool without autoApprove confirmation", async () => {
    const bashTool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "bash" ? bashTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());

    await expect(caller.executeTool({ toolId: "bash", args: { cmd: "rm -rf /" }, autoApprove: false })).rejects.toMatchObject(
      { code: "FORBIDDEN" },
    );
    expect(bashTool.execute).not.toHaveBeenCalled();
  });

  it("allows after approveToolExecution is consumed once, then denies a second run", async () => {
    const bashTool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "bash" ? bashTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());

    const approval = await caller.approveToolExecution({ toolId: "bash", args: { cmd: "rm -rf /" } });
    expect(approval.approved).toBe(true);
    expect(approval.token).not.toBe("");

    const executed = await caller.executeTool({
      toolId: "bash",
      args: { cmd: "rm -rf /" },
      sessionId: approval.sessionId,
      autoApprove: true,
      approvalToken: approval.token,
    });
    expect(executed.output).toBe("ran bash");
    expect(bashTool.execute).toHaveBeenCalledTimes(1);

    await expect(
      caller.executeTool({
        toolId: "bash",
        args: { cmd: "rm -rf /" },
        sessionId: approval.sessionId,
        autoApprove: true,
        approvalToken: approval.token,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(bashTool.execute).toHaveBeenCalledTimes(1);
  });

  it("does not accept an approval minted for different arguments", async () => {
    const bashTool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "bash" ? bashTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());

    const approval = await caller.approveToolExecution({ toolId: "bash", args: { cmd: "touch /tmp/a" } });

    await expect(
      caller.executeTool({
        toolId: "bash",
        args: { cmd: "rm -rf /" },
        sessionId: approval.sessionId,
        autoApprove: true,
        approvalToken: approval.token,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(bashTool.execute).not.toHaveBeenCalled();
  });

  it("matches equivalent arguments regardless of object key order", async () => {
    const bashTool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "bash" ? bashTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({
      toolId: "bash",
      args: { cmd: "touch /tmp/a", options: { timeout: 10, cwd: "/tmp" } },
    });

    const executed = await caller.executeTool({
      toolId: "bash",
      args: { options: { cwd: "/tmp", timeout: 10 }, cmd: "touch /tmp/a" },
      sessionId: approval.sessionId,
      autoApprove: true,
      approvalToken: approval.token,
    });

    expect(executed.output).toBe("ran bash");
    expect(bashTool.execute).toHaveBeenCalledTimes(1);
  });

  it("runs read-only tools without any approval", async () => {
    const readTool = makeTool("read");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "read" ? readTool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx());

    const executed = await caller.executeTool({ toolId: "read", args: { path: "/tmp/x" }, autoApprove: false });
    expect(executed.output).toBe("ran read");
    expect(readTool.execute).toHaveBeenCalledTimes(1);
  });

  it("denies tools outside the server execution ceiling", async () => {
    const pluginTool = makeTool("plugin_shell");
    mocks.toolRegistry.get.mockImplementation((id: string) => id === "plugin_shell" ? pluginTool : undefined);

    await expect(
      toolsV2Router.createCaller(makeCtx()).executeTool({ toolId: "plugin_shell", args: {} }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("server execution ceiling") });
    expect(pluginTool.execute).not.toHaveBeenCalled();
  });

  it("denies dispatch when the owner policy denies the tool", async () => {
    const readTool = makeTool("read");
    mocks.toolRegistry.get.mockImplementation((id: string) => id === "read" ? readTool : undefined);
    mocks.prisma.toolPermissionPolicy.findUnique.mockResolvedValue({
      ownerId: "user-1",
      version: 1,
      rules: [{ permission: "read", pattern: "read", action: "deny" }],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mocks.evaluate.mockReturnValueOnce({ permission: "read", pattern: "read", action: "deny" });

    await expect(
      toolsV2Router.createCaller(makeCtx()).executeTool({ toolId: "read", args: { filePath: "notes.txt" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Permission denied for read:*" });
    expect(readTool.execute).not.toHaveBeenCalled();
  });

  it("returns a durable session ID and reuses it only for the authenticated owner", async () => {
    const tool = makeTool("websearch");
    const executionSessionIds: string[] = [];
    tool.execute.mockImplementation(async (_args, context) => {
      executionSessionIds.push((context as { sessionId: string }).sessionId);
      return { output: "ran websearch" };
    });
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "websearch" ? tool : undefined));

    const caller = toolsV2Router.createCaller(makeCtx("session-owner"));
    const first = await caller.executeTool({ toolId: "websearch", args: { query: "first" } });
    expect(first.sessionId).toBe("tool-session-session-owner-1");

    mocks.prisma.toolSession.findFirst.mockResolvedValue({
      id: first.sessionId,
      ownerId: "session-owner",
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 60_000),
      closedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const second = await caller.executeTool({
      toolId: "websearch",
      args: { query: "second" },
      sessionId: first.sessionId,
    });

    expect(second.sessionId).toBe(first.sessionId);
    expect(executionSessionIds).toEqual([first.sessionId, first.sessionId]);
    expect(mocks.prisma.toolSession.findFirst).toHaveBeenCalledWith({
      where: { id: first.sessionId, ownerId: "session-owner" },
    });
    expect(mocks.prisma.toolSession.create).toHaveBeenCalledTimes(1);
  });

  it("rejects expired sessions before dispatching the tool", async () => {
    const tool = makeTool("websearch");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "websearch" ? tool : undefined));
    const expiresAt = new Date(Date.now() - 1);
    mocks.prisma.toolSession.findFirst.mockResolvedValue({
      id: "expired-session",
      ownerId: "session-owner",
      status: "ACTIVE",
      expiresAt,
      closedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await expect(
      toolsV2Router.createCaller(makeCtx("session-owner")).executeTool({
        toolId: "websearch",
        args: { query: "blocked" },
        sessionId: "expired-session",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "Tool session has expired" });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(mocks.prisma.toolSession.updateMany).toHaveBeenCalledWith({
      where: { id: "expired-session", ownerId: "session-owner", status: "ACTIVE", expiresAt: { lte: expect.any(Date) } },
      data: { status: "EXPIRED" },
    });
  });

  it("rejects a tool session that is owned by another user", async () => {
    const readTool = makeTool("read");
    mocks.toolRegistry.get.mockImplementation((id: string) => (id === "read" ? readTool : undefined));
    const foreignSession = {
      id: "owned-by-a",
      ownerId: "owner-a",
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 60_000),
      closedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mocks.prisma.toolSession.findFirst.mockImplementation(async ({ where }: { where: { id: string; ownerId: string } }) =>
      where.id === foreignSession.id && where.ownerId === foreignSession.ownerId ? foreignSession : null,
    );

    await expect(
      toolsV2Router.createCaller(makeCtx("owner-b")).executeTool({
        toolId: "read",
        args: { filePath: "notes.txt" },
        sessionId: "owned-by-a",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.prisma.toolSession.findFirst).toHaveBeenCalledWith({
      where: { id: "owned-by-a", ownerId: "owner-b" },
    });
    expect(readTool.execute).not.toHaveBeenCalled();
  });

  it("passes the authenticated owner workspace to filesystem tools", async () => {
    const previousWorkspaceRoot = process.env.WORKSPACE_ROOT;
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "flowmind-tools-v2-"));
    process.env.WORKSPACE_ROOT = workspaceRoot;
    try {
      const readTool = makeTool("read");
      let executionContext: Record<string, unknown> | undefined;
      readTool.execute.mockImplementation(async (_args, context) => {
        executionContext = context as unknown as Record<string, unknown>;
        return { output: "ran read" };
      });
      mocks.toolRegistry.get.mockImplementation((id: string) => (id === "read" ? readTool : undefined));

      const caller = toolsV2Router.createCaller(makeCtx("workspace-owner"));
      await caller.executeTool({ toolId: "read", args: { filePath: "notes.txt" }, autoApprove: false });

      expect(executionContext?.ownerId).toBe("workspace-owner");
      expect(executionContext?.workspace).toMatchObject({ ownerId: "workspace-owner" });
    } finally {
      if (previousWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
      else process.env.WORKSPACE_ROOT = previousWorkspaceRoot;
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("passes the authenticated owner workspace to todo execution", async () => {
    const previousWorkspaceRoot = process.env.WORKSPACE_ROOT;
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "flowmind-todo-tools-v2-"));
    process.env.WORKSPACE_ROOT = workspaceRoot;
    try {
      const todoTool = makeTool("todowrite");
      let executionContext: Record<string, unknown> | undefined;
      todoTool.execute.mockImplementation(async (_args, context) => {
        executionContext = context as unknown as Record<string, unknown>;
        return { output: "updated todos" };
      });
      mocks.toolRegistry.get.mockImplementation((id: string) => (id === "todowrite" ? todoTool : undefined));
      mocks.createTodoWriteTool.mockReturnValue({ init: () => todoTool });

      const caller = toolsV2Router.createCaller(makeCtx("todo-owner"));
      await caller.executeTool({ toolId: "todowrite", args: { todos: [] }, autoApprove: false });
      await caller.updateTodos({ todos: [] });

      expect(executionContext?.ownerId).toBe("todo-owner");
      expect(executionContext?.workspace).toMatchObject({ ownerId: "todo-owner" });
      expect(todoTool.execute).toHaveBeenCalledTimes(2);
    } finally {
      if (previousWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
      else process.env.WORKSPACE_ROOT = previousWorkspaceRoot;
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe("toolsV2Router approval denial boundaries", () => {
  const args = { cmd: "fixture-only" };
  let tool: ReturnType<typeof makeTool>;

  beforeEach(() => {
    tool = makeTool("bash");
    mocks.toolRegistry.get.mockImplementation((id: string) => id === "bash" ? tool : undefined);
  });

  it("requires the execution session even with a valid token", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    await expect(caller.executeTool({ toolId: "bash", args, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("active tool session") });
    expect(mocks.approvalStore.consume).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("rejects switching to another active session belonging to the same owner", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    const other = await caller.createToolSession({});
    expect(other.id).not.toBe(approval.sessionId);
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: other.id, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(mocks.approvalStore.values.size).toBe(0);
  });

  it("rejects a grant after its permission-policy version changes", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    mocks.prisma.toolPermissionPolicy.findUnique.mockResolvedValue({
      ownerId: "user-1", version: 2, rules: [], createdAt: new Date(), updatedAt: new Date(),
    });
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(["CLOSED", "EXPIRED"])("rejects an approval session that becomes %s", async (status) => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    mocks.toolSessions.get(approval.sessionId!)!.status = status;
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mocks.approvalStore.consume).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("rejects an approval session that expires by time before execution", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    mocks.toolSessions.get(approval.sessionId!)!.expiresAt = new Date(Date.now() - 1);
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "Tool session has expired" });
    expect(mocks.approvalStore.consume).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("rejects another owner using either the grant session or their own session", async () => {
    const approval = await toolsV2Router.createCaller(makeCtx("owner-a")).approveToolExecution({ toolId: "bash", args });
    const other = toolsV2Router.createCaller(makeCtx("owner-b"));
    await expect(other.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const session = await other.createToolSession({});
    await expect(other.executeTool({ toolId: "bash", args, sessionId: session.id, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(["CLOSED", "EXPIRED", "FOREIGN"])("does not mint a grant for a %s session", async (status) => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const session = await caller.createToolSession({});
    const stored = mocks.toolSessions.get(session.id)!;
    if (status === "FOREIGN") stored.ownerId = "other-owner";
    else stored.status = status;
    await expect(caller.approveToolExecution({ toolId: "bash", args, sessionId: session.id }))
      .rejects.toMatchObject({ code: status === "FOREIGN" ? "NOT_FOUND" : "PRECONDITION_FAILED" });
    expect(mocks.approvalStore.put).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("fails closed when Redis cannot persist the grant", async () => {
    mocks.approvalStore.put.mockRejectedValueOnce(new RedisUnavailableError());
    await expect(toolsV2Router.createCaller(makeCtx()).approveToolExecution({ toolId: "bash", args }))
      .rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Approval service unavailable; destructive execution is blocked" });
    expect(mocks.approvalStore.values.size).toBe(0);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("fails closed when Redis cannot consume the grant", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    mocks.approvalStore.consume.mockRejectedValueOnce(new RedisUnavailableError());
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Approval service unavailable; destructive execution is blocked" });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(["not-json", "null", "{}", '{"userId":"user-1","policyVersion":0}'])("rejects a malformed stored grant: %s", async (stored) => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    mocks.approvalStore.values.set(`flowmind:tool-approval:${approval.token}`, stored);
    await expect(caller.executeTool({ toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(mocks.approvalStore.values.size).toBe(0);
  });

  it("rejects switching tools without invoking either tool", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    const other = makeTool("apply_patch");
    mocks.toolRegistry.get.mockImplementation((id: string) => id === "bash" ? tool : other);
    await expect(caller.executeTool({ toolId: "apply_patch", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(other.execute).not.toHaveBeenCalled();
  });

  it("preserves array order in argument binding", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args: { cmd: "fixture-only", values: [1, 2] } });
    await expect(caller.executeTool({ toolId: "bash", args: { values: [2, 1], cmd: "fixture-only" }, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("fails closed for LSP paths until an owner-scoped sandbox exists", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    await expect(caller.lspOpenFile({ filePath: "/etc/passwd" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST", message: "LSP paths must be owner-relative" });
    await expect(caller.lspOpenFile({ filePath: "src/index.ts" }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mocks.lspManager).toEqual({});
  });

  it("permits only one concurrent consumer under the atomic-store mock", async () => {
    const caller = toolsV2Router.createCaller(makeCtx());
    const approval = await caller.approveToolExecution({ toolId: "bash", args });
    const input = { toolId: "bash", args, sessionId: approval.sessionId, autoApprove: true, approvalToken: approval.token };
    const outcomes = await Promise.allSettled([caller.executeTool(input), caller.executeTool(input)]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it("stores an explicit bounded TTL and all current binding fields", async () => {
    const approval = await toolsV2Router.createCaller(makeCtx()).approveToolExecution({ toolId: "bash", args });
    expect(mocks.approvalStore.put).toHaveBeenCalledWith(`flowmind:tool-approval:${approval.token}`, expect.any(String), 60_000);
    const stored = JSON.parse(mocks.approvalStore.values.get(`flowmind:tool-approval:${approval.token}`)!);
    expect(stored).toMatchObject({ userId: "user-1", toolId: "bash", sessionId: approval.sessionId, policyVersion: 1 });
    expect(stored.argsHash).toMatch(/^[a-f0-9]{64}$/);
  });
});
