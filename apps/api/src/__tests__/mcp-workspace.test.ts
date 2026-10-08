import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn() },
    orgSubscription: { findUnique: vi.fn() },
    session: { count: vi.fn() },
    pipeline: { count: vi.fn() },
    toolSession: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    toolPermissionPolicy: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    toolSessionEvent: { create: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
    mcpServer: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  },
  stateStore: { incr: vi.fn() },
}));

vi.mock("@flowmind/db", () => ({ prisma: mocks.prisma }));
vi.mock("../lib/redis", () => ({ getStateStore: () => mocks.stateStore }));
vi.mock("@flowmind/skill-engine", () => ({ SkillEngine: class {} }));
vi.mock("../routers/pipeline", () => ({ triggerPipelineForUser: vi.fn() }));
vi.mock("../services/context-engine", () => ({ getContextEngine: () => ({ search: vi.fn() }) }));
vi.mock("../services/provider-media", () => ({ buildMediaProvider: vi.fn() }));

import { TenantWorkspace } from "@flowmind/workspace";
import { mcpRouter } from "../routers/mcp";
import { mcpConnectionPool, mcpToolRouter } from "../services/mcp-client";

let workspaceBase: string;
let previousWorkspaceRoot: string | undefined;

function caller(userId: string | null) {
  return mcpRouter.createCaller({
    prisma: mocks.prisma,
    userId,
    hostClient: null,
    req: { method: "POST", headers: {} },
    res: {},
  } as never);
}

beforeEach(async () => {
  previousWorkspaceRoot = process.env.WORKSPACE_ROOT;
  workspaceBase = await mkdtemp(path.join(os.tmpdir(), "flowmind-mcp-api-workspace-"));
  process.env.WORKSPACE_ROOT = workspaceBase;
  vi.clearAllMocks();
  mocks.stateStore.incr.mockResolvedValue(1);
  mocks.prisma.user.findUnique.mockResolvedValue({ id: "owner-a", tier: "FREE", orgId: null, role: "USER" });
  mocks.prisma.orgSubscription.findUnique.mockResolvedValue(null);
  mocks.prisma.session.count.mockResolvedValue(0);
  mocks.prisma.pipeline.count.mockResolvedValue(0);
  const now = new Date();
  mocks.prisma.toolSession.create.mockImplementation(async ({ data }: { data: { ownerId: string; expiresAt: Date } }) => ({
    id: `mcp-session-${data.ownerId}-${Date.now()}-${Math.random()}`,
    ownerId: data.ownerId,
    status: "ACTIVE",
    expiresAt: data.expiresAt,
    closedAt: null,
    createdAt: now,
    updatedAt: now,
  }));
  mocks.prisma.toolSession.findFirst.mockImplementation(async ({ where }: { where: { id: string; ownerId: string } }) => ({
    id: where.id,
    ownerId: where.ownerId,
    status: "ACTIVE",
    expiresAt: new Date(Date.now() + 60_000),
    closedAt: null,
    createdAt: now,
    updatedAt: now,
  }));
  mocks.prisma.toolSession.updateMany.mockResolvedValue({ count: 0 });
  mocks.prisma.toolPermissionPolicy.findUnique.mockResolvedValue(null);
  mocks.prisma.toolPermissionPolicy.create.mockImplementation(async ({ data }: { data: { ownerId: string } }) => ({
    ownerId: data.ownerId,
    version: 1,
    rules: [],
    createdAt: now,
    updatedAt: now,
  }));
  mocks.prisma.toolPermissionPolicy.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.toolSessionEvent.create.mockImplementation(async ({ data }: { data: { sessionId: string; type: string; data: Record<string, unknown> } }) => ({
    id: 1,
    sessionId: data.sessionId,
    type: data.type,
    data: data.data,
    createdAt: now,
  }));
  mocks.prisma.toolSessionEvent.findMany.mockResolvedValue([]);
  mocks.prisma.toolSessionEvent.deleteMany.mockResolvedValue({ count: 0 });
  mocks.prisma.toolSessionEvent.createMany.mockResolvedValue({ count: 0 });
  mocks.prisma.mcpServer.findFirst.mockResolvedValue(null);
  mocks.prisma.mcpServer.findMany.mockResolvedValue([]);
  mocks.prisma.mcpServer.update.mockResolvedValue({});
});

afterEach(async () => {
  if (previousWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
  else process.env.WORKSPACE_ROOT = previousWorkspaceRoot;
  await rm(workspaceBase, { recursive: true, force: true });
});

describe("authenticated MCP workspace dispatch", () => {
  it("opens and closes the authenticated owner's workspace around file operations", async () => {
    const closeSpy = vi.spyOn(TenantWorkspace.prototype, "close");
    const owner = caller("owner-a");

    await expect(owner.execute({
      toolName: "flowmind.files.write",
      args: { path: "notes/hello.txt", content: "owner-a" },
    })).resolves.toMatchObject({ success: true });
    await expect(owner.execute({
      toolName: "flowmind.files.read",
      args: { path: "notes/hello.txt" },
    })).resolves.toMatchObject({ success: true, data: { content: "owner-a" } });
    await expect(caller("owner-b").execute({
      toolName: "flowmind.files.read",
      args: { path: "notes/hello.txt" },
    })).resolves.toMatchObject({ success: false });

    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(closeSpy.mock.instances.map((workspace) => (workspace as TenantWorkspace).ownerId)).toEqual(["owner-a", "owner-a", "owner-b"]);
    closeSpy.mockRestore();
  });

  it("maps an unavailable canonical workspace instead of returning an empty result", async () => {
    const alias = path.join(workspaceBase, "alias");
    await symlink(workspaceBase, alias);
    process.env.WORKSPACE_ROOT = alias;

    await expect(caller("owner-a").execute({
      toolName: "flowmind.files.search",
      args: { query: "secret" },
    })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "MCP workspace is unavailable",
    });
    expect(await readdir(workspaceBase)).toEqual(["alias"]);
  });

  it("does not provision a workspace for unsupported native execution", async () => {
    const result = await caller("owner-a").execute({
      toolName: "flowmind.code.execute",
      args: { language: "python", code: "print('unsafe')" },
    });

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("verified bounded") });
    expect(await readdir(workspaceBase)).toEqual([]);
  });

  it("keeps the executor result contract for workspace path errors", async () => {
    const result = await caller("owner-a").execute({
      toolName: "flowmind.files.read",
      args: { path: "/etc/passwd" },
    });

    expect(result).toMatchObject({ success: false, error: "Workspace path must use relative POSIX components" });
    expect(result).not.toHaveProperty("data");
  });

  it("applies the durable owner policy before MCP dispatch", async () => {
    mocks.prisma.toolPermissionPolicy.findUnique.mockResolvedValue({
      ownerId: "owner-a",
      version: 1,
      rules: [{ permission: "read", pattern: "*", action: "deny" }],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });

    await expect(caller("owner-a").execute({
      toolName: "flowmind.files.read",
      args: { path: "notes/hello.txt" },
    })).rejects.toMatchObject({ message: "Permission denied for read:notes/hello.txt" });
  });
});

describe("authenticated external MCP routing", () => {
  const ownerAServer = {
    id: "server-a",
    userId: "owner-a",
    name: "owner-a server",
    transport: "STREAMABLE_HTTP" as const,
    command: null,
    args: null,
    baseUrl: "https://owner-a.example/mcp",
    headers: null,
    enabled: true,
    lastError: null,
    lastConnectedAt: null,
    lastToolCount: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const ownerBServer = { ...ownerAServer, id: "server-b", userId: "owner-b", name: "owner-b server" };

  beforeEach(() => {
    mcpToolRouter.unregisterServer(ownerAServer.id);
    mcpToolRouter.unregisterServer(ownerBServer.id);
    mcpToolRouter.register("remote.echo", ownerAServer.id);
    mocks.prisma.mcpServer.findFirst.mockImplementation(async ({ where }: { where: { id: string; userId: string } }) => {
      if (where.userId === ownerAServer.userId && where.id === ownerAServer.id) return ownerAServer;
      if (where.userId === ownerBServer.userId && where.id === ownerBServer.id) return ownerBServer;
      return null;
    });
  });

  afterEach(() => {
    mcpToolRouter.unregisterServer(ownerAServer.id);
    mcpToolRouter.unregisterServer(ownerBServer.id);
    vi.restoreAllMocks();
  });

  it("does not route owner A to owner B's server", async () => {
    await expect(caller("owner-a").execute({
      toolName: "remote.echo",
      serverId: ownerBServer.id,
      args: {},
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects a disabled or deleted server immediately before dispatch", async () => {
    const callTool = vi.spyOn(mcpConnectionPool, "callTool").mockResolvedValue({
      success: true,
      content: "should not dispatch",
      isError: false,
    });

    mocks.prisma.mcpServer.findFirst.mockResolvedValueOnce(ownerAServer).mockResolvedValueOnce({ ...ownerAServer, enabled: false });
    await expect(caller("owner-a").execute({ toolName: "remote.echo", serverId: ownerAServer.id, args: {} }))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("disabled") });

    mocks.prisma.mcpServer.findFirst.mockResolvedValueOnce(ownerAServer).mockResolvedValueOnce(null);
    await expect(caller("owner-a").execute({ toolName: "remote.echo", serverId: ownerAServer.id, args: {} }))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("no longer available") });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("rejects ambiguous unqualified tool names", async () => {
    mcpToolRouter.register("remote.echo", ownerBServer.id);
    await expect(caller("owner-a").execute({ toolName: "remote.echo", args: {} }))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining("ambiguous") });
  });

  it("does not let _userId override the authenticated owner", async () => {
    await expect(caller("owner-a").execute({
      toolName: "remote.echo",
      serverId: ownerBServer.id,
      _userId: "owner-b",
      args: {},
    } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("dispatches an enabled owner-qualified server without external credentials", async () => {
    const callTool = vi.spyOn(mcpConnectionPool, "callTool").mockResolvedValue({
      success: true,
      content: "owner-a result",
      isError: false,
    });

    await expect(caller("owner-a").execute({
      toolName: "remote.echo",
      serverId: ownerAServer.id,
      args: { value: "safe" },
    })).resolves.toEqual({ success: true, data: { content: "owner-a result", structuredContent: undefined } });
    expect(callTool).toHaveBeenCalledWith(expect.objectContaining({ id: ownerAServer.id, ownerId: "owner-a" }), "remote.echo", { value: "safe" });
  });
});
