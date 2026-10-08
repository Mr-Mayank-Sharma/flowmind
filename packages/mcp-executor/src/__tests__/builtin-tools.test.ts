import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest"
import { unlinkSync, writeFileSync } from "node:fs"
import { link, mkdtemp, readFile as readHostFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpExecutor, McpServerRegistry, McpConnectionPool, McpToolRouter, BUILT_IN_TOOLS } from "../index"
import type { McpExecutorContext, McpServerConfig, TokenStore } from "../index"
import { openTenantWorkspace, type TenantWorkspace } from "@flowmind/workspace"

vi.mock("@flowmind/db", () => ({ prisma: {} }))

const mockTokenStore: TokenStore = {
  getToken: async () => null,
  setToken: async () => {},
  refreshToken: async () => ({ accessToken: "", refreshToken: "", expiresAt: new Date(), provider: "test", scopes: [] }),
}

const makeExecutor = (context?: McpExecutorContext) =>
  new McpExecutor(new McpServerRegistry(), new McpConnectionPool(), new McpToolRouter(), mockTokenStore, context)

const workspaceRoots: string[] = []
const workspaces: TenantWorkspace[] = []

async function createWorkspace(ownerId: string): Promise<{ root: string; ownerRoot: string; workspace: TenantWorkspace }> {
  const root = await mkdtemp(join(tmpdir(), "flowmind-mcp-workspace-"))
  workspaceRoots.push(root)
  const ownerRoot = join(root, ownerId)
  const workspace = await openTenantWorkspace({ ownerId, rootPath: ownerRoot })
  workspaces.push(workspace)
  return { root, ownerRoot, workspace }
}

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => workspace.close()))
  await Promise.all(workspaceRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const jsonResponse = (body: unknown, ok = true, status = 200) => ({
  ok,
  status,
  text: async () => JSON.stringify(body),
  json: async () => body,
  blob: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
})

const STUBBED_TOOLS = [
  "flowmind.git.pr",
  "flowmind.slack.message",
  "flowmind.github.issue",
  "flowmind.notion.page",
  "flowmind.memory.search",
  "flowmind.skill.run",
  "flowmind.pipeline.trigger",
  "flowmind.image.generate",
]

const UNAVAILABLE_TOOLS = [
  "flowmind.code.execute",
  "flowmind.code.lint",
  "flowmind.db.query",
  "flowmind.git.diff",
  "flowmind.git.commit",
  "flowmind.audio.transcribe",
]

describe("built-in tools", () => {
  it("marks supported previously-stubbed tools as implemented", () => {
    for (const name of STUBBED_TOOLS) {
      const tool = BUILT_IN_TOOLS.find((t) => t.name === name)
      expect(tool, name).toBeDefined()
      expect(tool!.implemented, name).toBe(true)
    }
  })

  it("advertises unbounded local tools as unavailable", () => {
    for (const name of UNAVAILABLE_TOOLS) {
      expect(BUILT_IN_TOOLS.find((tool) => tool.name === name)?.implemented, name).toBe(false)
    }
  })
})

describe("MCP workspace file tools", () => {
  it("reads, writes, and searches only through the owner workspace", async () => {
    const { workspace } = await createWorkspace("owner-a")
    const executor = makeExecutor()

    const writeResult = await executor.execute("flowmind.files.write", {
      path: "notes/hello.txt",
      content: "owner-a secret",
    }, "owner-a", { workspace })
    expect(writeResult).toEqual({ success: true, data: { written: true, path: "notes/hello.txt", size: 14 } })

    const readResult = await executor.execute("flowmind.files.read", { path: "notes/hello.txt" }, "owner-a", { workspace })
    expect(readResult).toEqual({ success: true, data: { content: "owner-a secret", path: "notes/hello.txt", size: 14 } })

    const searchResult = await executor.execute("flowmind.files.search", { query: "secret" }, "owner-a", { workspace })
    expect(searchResult).toEqual({
      success: true,
      data: { query: "secret", files: ["notes/hello.txt"], count: 1 },
    })
  })

  it("rejects missing or foreign workspace capabilities before file access", async () => {
    const { workspace: ownerWorkspace } = await createWorkspace("owner-a")
    const { workspace: foreignWorkspace } = await createWorkspace("owner-b")
    const executor = makeExecutor()

    await expect(executor.execute("flowmind.files.read", { path: "secret.txt" }, "owner-a")).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("owner-bound workspace capability"),
    })
    await expect(executor.execute("flowmind.files.write", { path: "secret.txt", content: "nope" }, "owner-a", { workspace: foreignWorkspace })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("execution owner"),
    })
    await expect(executor.execute("flowmind.files.search", { query: "secret" }, "owner-a", { workspace: ownerWorkspace })).resolves.toMatchObject({
      success: true,
      data: { files: [], count: 0 },
    })
  })

  it("rejects absolute, traversal, and caller-selected root paths", async () => {
    const { workspace } = await createWorkspace("owner-a")
    const executor = makeExecutor()

    for (const filePath of ["/etc/passwd", "../owner-b/secret.txt", "nested/../../secret.txt"]) {
      await expect(executor.execute("flowmind.files.read", { path: filePath }, "owner-a", { workspace })).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/workspace path|invalid/i),
      })
    }

    await expect(executor.execute("flowmind.files.search", {
      query: "secret",
      rootPath: "/etc",
    }, "owner-a", { workspace })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("Unrecognized key"),
    })
  })

  it("denies symlinks and hard links without touching outside content", async () => {
    const { root, ownerRoot, workspace } = await createWorkspace("owner-a")
    const outsidePath = join(root, "outside.txt")
    await writeFile(outsidePath, "outside-original")
    await symlink(outsidePath, join(ownerRoot, "linked.txt"))
    await link(outsidePath, join(ownerRoot, "hard-linked.txt"))
    const executor = makeExecutor()

    await expect(executor.execute("flowmind.files.read", { path: "linked.txt" }, "owner-a", { workspace })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not allowed"),
    })
    await expect(executor.execute("flowmind.files.write", { path: "hard-linked.txt", content: "changed" }, "owner-a", { workspace })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not allowed"),
    })
    await expect(executor.execute("flowmind.files.search", { query: "outside" }, "owner-a", { workspace })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("not allowed"),
    })
    await expect(readHostFile(outsidePath, "utf8")).resolves.toBe("outside-original")
  })

  it("fails closed for native, local Git, and audio operations", async () => {
    const executor = makeExecutor({ mediaProvider: vi.fn() as never })
    for (const [toolName, args] of [
      ["flowmind.code.execute", { language: "python", code: "open('/tmp/unsafe', 'w')" }],
      ["flowmind.code.lint", { language: "typescript", code: "process.exit()" }],
      ["flowmind.git.diff", { repoPath: "/etc" }],
      ["flowmind.git.commit", { repoPath: "/etc", message: "unsafe" }],
      ["flowmind.audio.transcribe", { filePath: "/etc/passwd" }],
    ] as const) {
      await expect(executor.execute(toolName, args, "owner-a")).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining("verified bounded"),
      })
    }
  })

  it("requires an owner-qualified server for external tools", async () => {
    const toolRouter = new McpToolRouter()
    toolRouter.register("remote.echo", "server-a")
    toolRouter.register("remote.echo", "server-b")
    const callTool = vi.fn(async () => ({ success: true, content: "ok", isError: false }))
    const executor = new McpExecutor(
      new McpServerRegistry(),
      { callTool } as unknown as McpConnectionPool,
      toolRouter,
      mockTokenStore,
    )
    const server: McpServerConfig = {
      id: "server-a",
      ownerId: "owner-a",
      name: "owned server",
      transport: "streamable-http",
      baseUrl: "https://example.test/mcp",
      enabled: true,
    }

    await expect(executor.execute("remote.echo", {}, "owner-a")).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("owner-qualified"),
    })
    expect(toolRouter.resolve("remote.echo")).toBeUndefined()
    await expect(executor.execute("remote.echo", {}, "owner-a", {
      externalServerId: server.id,
      ownerContext: {
        ownerId: "owner-a",
        resolveServer: async () => server,
      },
    })).resolves.toEqual({
      success: true,
      data: { content: "ok", structuredContent: undefined },
    })
    expect(callTool).toHaveBeenCalledWith(server, "remote.echo", {})
  })
})

describe("flowmind.memory.search", () => {
  it("returns mapped results from the injected context engine", async () => {
    const contextEngine = {
      search: vi.fn(async () => [
        { id: "m1", content: "hello", score: 0.9, metadata: {} },
        { id: "m2", content: "world", score: 0.5, metadata: {} },
      ]),
    }
    const executor = makeExecutor({ contextEngine })
    const res = await executor.execute("flowmind.memory.search", { query: "hi", limit: 2 }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({
      query: "hi",
      count: 2,
      results: [
        { id: "m1", content: "hello", score: 0.9 },
        { id: "m2", content: "world", score: 0.5 },
      ],
    })
    expect(contextEngine.search).toHaveBeenCalledWith({ text: "hi", userId: "u1", topK: 2 })
  })

  it("fails loudly when no context engine is injected", async () => {
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.memory.search", { query: "hi" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires a context engine")
  })
})

describe("flowmind.skill.run", () => {
  it("executes via the injected skill engine", async () => {
    const skillEngine = {
      execute: vi.fn(async () => ({ output: "done", success: true, durationMs: 12 })),
    }
    const executor = makeExecutor({ skillEngine })
    const res = await executor.execute("flowmind.skill.run", { skillId: "s1", input: { a: 1 } }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ output: "done", success: true, durationMs: 12 })
    expect(skillEngine.execute).toHaveBeenCalledWith("s1", { userId: "u1", input: '{"a":1}' })
  })

  it("fails loudly when no skill engine is injected", async () => {
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.skill.run", { skillId: "s1" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires a skill engine")
  })
})

describe("flowmind.pipeline.trigger", () => {
  it("triggers via the injected callback", async () => {
    const triggerPipeline = vi.fn(async () => ({ runId: "r1", status: "RUNNING" }))
    const executor = makeExecutor({ triggerPipeline })
    const res = await executor.execute("flowmind.pipeline.trigger", { pipelineId: "p1", input: { x: 1 } }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ runId: "r1", status: "RUNNING" })
    expect(triggerPipeline).toHaveBeenCalledWith({ pipelineId: "p1", input: { x: 1 }, userId: "u1" })
  })

  it("fails loudly when no trigger is injected", async () => {
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.pipeline.trigger", { pipelineId: "p1" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires a pipeline trigger")
  })
})

describe("flowmind.db.query", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails closed when DATABASE_URL is unset", async () => {
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.db.query", { connectionId: "default", sql: "SELECT 1" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("verified bounded")
  })

  it("does not use the operator database for tenant queries", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://operator:secret@localhost:5432/flowmind")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.db.query", { connectionId: "default", sql: "SELECT id FROM users" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("verified bounded")
  })

  it("rejects writes before any SQL guard or database access", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://operator:secret@localhost:5432/flowmind")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.db.query", { connectionId: "default", sql: "DELETE FROM users" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("verified bounded")
  })
})

describe("flowmind.image.generate", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails without an owner media provider despite a process-level HF_TOKEN", async () => {
    vi.stubEnv("HF_TOKEN", "operator-must-not-bypass-policy")
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.image.generate", { prompt: "a cat" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("owner-scoped media provider")
    expect(network).not.toHaveBeenCalled()
  })

  it("uses only the executor actor's injected media facade", async () => {
    const generateImage = vi.fn(async () => ({ url: "data:image/png;base64,AQID", format: "png" as const }))
    const mediaProvider = vi.fn(() => ({ generateImage, transcribeAudio: vi.fn() }))
    const executor = makeExecutor({ mediaProvider })
    const res = await executor.execute("flowmind.image.generate", { prompt: "a cat" }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ url: "data:image/png;base64,AQID", format: "png" })
    expect(mediaProvider).toHaveBeenCalledExactlyOnceWith("u1")
    expect(generateImage).toHaveBeenCalledExactlyOnceWith("a cat", undefined)
  })

  it("preserves a safe failure from the injected API media facade", async () => {
    const generateImage = vi.fn().mockRejectedValue(new Error("Add a personal API key for the selected provider"))
    const executor = makeExecutor({ mediaProvider: () => ({ generateImage, transcribeAudio: vi.fn() }) })
    const res = await executor.execute("flowmind.image.generate", { prompt: "a cat" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toBe("Add a personal API key for the selected provider")
  })
})

describe("flowmind.audio.transcribe", () => {
  const audioPath = join(tmpdir(), "flowmind-test-audio.bin")

  beforeAll(() => writeFileSync(audioPath, Buffer.from([0, 1, 2])))
  afterAll(() => {
    try {
      unlinkSync(audioPath)
    } catch {
      // ignore
    }
  })
  afterEach(() => vi.unstubAllEnvs())

  it("fails closed before reading a caller-supplied host path", async () => {
    vi.stubEnv("HF_TOKEN", "operator-must-not-bypass-policy")
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    const transcribeAudio = vi.fn()
    const executor = makeExecutor({ mediaProvider: () => ({ generateImage: vi.fn(), transcribeAudio }) })
    const res = await executor.execute("flowmind.audio.transcribe", { filePath: audioPath }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("verified bounded")
    expect(network).not.toHaveBeenCalled()
    expect(transcribeAudio).not.toHaveBeenCalled()
  })
})

describe("flowmind.git.pr", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails loudly when GITHUB_TOKEN is unset", async () => {
    vi.stubEnv("GITHUB_TOKEN", "")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.git.pr", { repoPath: "acme/app", title: "T", head: "feat", base: "main" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires GITHUB_TOKEN")
  })

  it("rejects non-owner/repo paths", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-test")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.git.pr", { repoPath: "C:\\repo", title: "T", head: "feat", base: "main" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("owner/repo")
  })

  it("creates a pull request", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-test")
    const fetchMock = vi.fn(async () => jsonResponse({ html_url: "https://github.com/acme/app/pull/7", number: 7 }))
    vi.stubGlobal("fetch", fetchMock)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.git.pr", { repoPath: "acme/app", title: "T", head: "feat", base: "main", body: "b" }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ url: "https://github.com/acme/app/pull/7", number: 7 })
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/acme/app/pulls", expect.objectContaining({ method: "POST" }))
  })
})

describe("flowmind.github.issue", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails loudly when GITHUB_TOKEN is unset", async () => {
    vi.stubEnv("GITHUB_TOKEN", "")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.github.issue", { repo: "acme/app", title: "T" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires GITHUB_TOKEN")
  })

  it("creates an issue", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-test")
    const fetchMock = vi.fn(async () => jsonResponse({ id: 42, html_url: "https://github.com/acme/app/issues/42", number: 42 }))
    vi.stubGlobal("fetch", fetchMock)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.github.issue", { repo: "acme/app", title: "Bug", body: "desc", labels: ["bug"] }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ id: 42, url: "https://github.com/acme/app/issues/42", number: 42 })
  })

  it("updates an issue when issueNumber is provided", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-test")
    const fetchMock = vi.fn(async () => jsonResponse({ id: 42, html_url: "https://github.com/acme/app/issues/42", number: 42 }))
    vi.stubGlobal("fetch", fetchMock)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.github.issue", { repo: "acme/app", title: "Bug", action: "update", issueNumber: 42 }, "u1")
    expect(res.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/acme/app/issues/42", expect.objectContaining({ method: "PATCH" }))
  })

  it("fails loudly when update lacks issueNumber", async () => {
    vi.stubEnv("GITHUB_TOKEN", "gh-test")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.github.issue", { repo: "acme/app", title: "Bug", action: "update" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires issueNumber")
  })
})

describe("flowmind.slack.message", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails loudly when SLACK_BOT_TOKEN is unset", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.slack.message", { channel: "#general", text: "hi" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires SLACK_BOT_TOKEN")
  })

  it("posts a message", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "slack-test")
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, ts: "123.456", channel: "C123" }))
    vi.stubGlobal("fetch", fetchMock)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.slack.message", { channel: "#general", text: "hi" }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ ts: "123.456", channel: "C123" })
    expect(fetchMock).toHaveBeenCalledWith("https://slack.com/api/chat.postMessage", expect.objectContaining({ method: "POST" }))
  })

  it("surfaces Slack API errors", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "slack-test")
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: false, error: "invalid_auth" })))
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.slack.message", { channel: "#general", text: "hi" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("Slack API error: invalid_auth")
  })
})

describe("flowmind.notion.page", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("fails loudly when NOTION_TOKEN is unset", async () => {
    vi.stubEnv("NOTION_TOKEN", "")
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.notion.page", { parentId: "p1", title: "T" }, "u1")
    expect(res.success).toBe(false)
    expect(res.error).toContain("requires NOTION_TOKEN")
  })

  it("creates a page", async () => {
    vi.stubEnv("NOTION_TOKEN", "nt-test")
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ id: "page-1", url: "https://notion.so/page-1" }))
    vi.stubGlobal("fetch", fetchMock)
    const executor = makeExecutor()
    const res = await executor.execute("flowmind.notion.page", { parentId: "p1", title: "T" }, "u1")
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ id: "page-1", url: "https://notion.so/page-1" })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe("https://api.notion.com/v1/pages")
    expect(init!.headers).toMatchObject({ "Notion-Version": "2022-06-28" })
  })
})
