import { z } from "zod"
import crypto from "crypto"
import { prisma } from "@flowmind/db"
import type { McpServerConfig } from "./types"
import { McpConnectionPool, mcpErrorMessage } from "./mcp-client"
import type { MediaProvider } from "@flowmind/pipeline-engine"
import { TenantWorkspace, WorkspaceError, type RelativePath } from "@flowmind/workspace"

export * from "./types"
export * from "./network-guard"
export * from "./security"
export * from "./mcp-client"

export type OAuthConfig = {
  authUrl: string
  tokenUrl: string
  scopes: string[]
  pkce: boolean
}

export const OAUTH_PROVIDERS: Record<string, OAuthConfig> = {
  github: {
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: ["repo", "read:user", "read:org"],
    pkce: false,
  },
  slack: {
    authUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    scopes: ["channels:read", "chat:write", "users:read"],
    pkce: true,
  },
  google: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/drive",
    ],
    pkce: true,
  },
  notion: {
    authUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    scopes: [],
    pkce: false,
  },
}

export function getClientId(provider: string): string | undefined {
  const map: Record<string, string | undefined> = {
    github: process.env.GITHUB_CLIENT_ID,
    slack: process.env.SLACK_CLIENT_ID,
    google: process.env.GOOGLE_CLIENT_ID,
    notion: process.env.NOTION_CLIENT_ID,
  }
  return map[provider]
}

export function getClientSecret(provider: string): string | undefined {
  const map: Record<string, string | undefined> = {
    github: process.env.GITHUB_CLIENT_SECRET,
    slack: process.env.SLACK_CLIENT_SECRET,
    google: process.env.GOOGLE_CLIENT_SECRET,
    notion: process.env.NOTION_CLIENT_SECRET,
  }
  return map[provider]
}

export type OAuthToken = {
  accessToken: string
  refreshToken?: string
  expiresAt: Date
  scopes: string[]
}

export type ServerCapability = {
  name: string
  version: string
  authRequired: boolean
  authProvider?: string
}

export type BuiltInTool = {
  name: string
  category: string
  description: string
  inputSchema: z.ZodTypeAny
  outputSchema: z.ZodTypeAny
  implemented: boolean
}

const toolInputSchemas: Record<string, z.ZodTypeAny> = {
  "flowmind.files.read": z.object({
    path: z.string(),
    encoding: z.enum(["utf-8", "utf8"]).optional(),
  }).strict(),
  "flowmind.files.write": z.object({
    path: z.string(),
    content: z.string(),
    encoding: z.enum(["utf-8", "utf8"]).optional(),
  }).strict(),
  "flowmind.files.search": z.object({
    query: z.string(),
  }).strict(),
  "flowmind.code.execute": z.object({
    language: z.enum(["python", "javascript", "typescript", "bash"]),
    code: z.string(),
    timeout: z.number().optional(),
  }),
  "flowmind.code.lint": z.object({
    language: z.enum(["python", "javascript", "typescript"]),
    code: z.string(),
  }),
  "flowmind.git.diff": z.object({
    repoPath: z.string(),
    baseRef: z.string().optional(),
    targetRef: z.string().optional(),
  }),
  "flowmind.git.commit": z.object({
    repoPath: z.string(),
    message: z.string(),
    path: z.string().optional(),
  }),
  "flowmind.git.pr": z.object({
    repoPath: z.string(),
    title: z.string(),
    head: z.string(),
    base: z.string(),
    body: z.string().optional(),
  }),
  "flowmind.web.fetch": z.object({
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
  }),
  "flowmind.web.search": z.object({
    query: z.string(),
    numResults: z.number().optional(),
  }),
  "flowmind.db.query": z.object({
    connectionId: z.string(),
    sql: z.string(),
    params: z.array(z.unknown()).optional(),
  }),
  "flowmind.email.send": z.object({
    to: z.string().email(),
    subject: z.string(),
    body: z.string(),
    html: z.string().optional(),
  }),
  "flowmind.slack.message": z.object({
    channel: z.string(),
    text: z.string(),
    blocks: z.array(z.unknown()).optional(),
  }),
  "flowmind.github.issue": z.object({
    repo: z.string(),
    title: z.string(),
    body: z.string().optional(),
    labels: z.array(z.string()).optional(),
    action: z.enum(["create", "update"]).optional(),
    issueNumber: z.number().optional(),
  }),
  "flowmind.notion.page": z.object({
    parentId: z.string(),
    title: z.string(),
    content: z.array(z.unknown()).optional(),
  }),
  "flowmind.memory.search": z.object({
    query: z.string(),
    limit: z.number().optional(),
    sessionId: z.string().optional(),
  }),
  "flowmind.skill.run": z.object({
    skillId: z.string(),
    input: z.record(z.unknown()).optional(),
  }),
  "flowmind.pipeline.trigger": z.object({
    pipelineId: z.string(),
    input: z.record(z.unknown()).optional(),
  }),
  "flowmind.image.generate": z.object({
    prompt: z.string(),
    model: z.string().optional(),
    size: z.string().optional(),
  }),
  "flowmind.audio.transcribe": z.object({
    filePath: z.string(),
    language: z.string().optional(),
  }),
}

export const BUILT_IN_TOOLS: BuiltInTool[] = [
  { name: "flowmind.files.read", category: "Filesystem", description: "Read files from user's workspace", inputSchema: toolInputSchemas["flowmind.files.read"]!, outputSchema: z.string(), implemented: true },
  { name: "flowmind.files.write", category: "Filesystem", description: "Write and create files", inputSchema: toolInputSchemas["flowmind.files.write"]!, outputSchema: z.object({ path: z.string(), size: z.number() }), implemented: true },
  { name: "flowmind.files.search", category: "Filesystem", description: "Full-text search across workspace", inputSchema: toolInputSchemas["flowmind.files.search"]!, outputSchema: z.array(z.object({ path: z.string(), snippet: z.string() })), implemented: true },
  { name: "flowmind.code.execute", category: "Code", description: "Unavailable until a verified bounded worker is configured", inputSchema: toolInputSchemas["flowmind.code.execute"]!, outputSchema: z.object({ stdout: z.string(), stderr: z.string(), exitCode: z.number() }), implemented: false },
  { name: "flowmind.code.lint", category: "Code", description: "Unavailable until a verified bounded code-analysis capability is configured", inputSchema: toolInputSchemas["flowmind.code.lint"]!, outputSchema: z.array(z.object({ line: z.number(), column: z.number(), message: z.string(), severity: z.string() })), implemented: false },
  { name: "flowmind.git.diff", category: "Git", description: "Unavailable until a bounded tenant repository capability is configured", inputSchema: toolInputSchemas["flowmind.git.diff"]!, outputSchema: z.string(), implemented: false },
  { name: "flowmind.git.commit", category: "Git", description: "Unavailable until a bounded tenant repository capability is configured", inputSchema: toolInputSchemas["flowmind.git.commit"]!, outputSchema: z.object({ commitHash: z.string() }), implemented: false },
  { name: "flowmind.git.pr", category: "Git", description: "Create a pull request on GitHub/GitLab", inputSchema: toolInputSchemas["flowmind.git.pr"]!, outputSchema: z.object({ url: z.string().url(), number: z.number() }), implemented: true },
  { name: "flowmind.web.fetch", category: "Web", description: "Fetch and parse web page content", inputSchema: toolInputSchemas["flowmind.web.fetch"]!, outputSchema: z.object({ status: z.number(), body: z.string(), headers: z.record(z.string()) }), implemented: true },
  { name: "flowmind.web.search", category: "Web", description: "Search the web (self-hosted Searxng)", inputSchema: toolInputSchemas["flowmind.web.search"]!, outputSchema: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string() })), implemented: true },
  { name: "flowmind.db.query", category: "Database", description: "Unavailable until a tenant-owned database capability is configured", inputSchema: toolInputSchemas["flowmind.db.query"]!, outputSchema: z.array(z.record(z.unknown())), implemented: false },
  { name: "flowmind.email.send", category: "Communication", description: "Send email via SMTP (env-configured or per-user 'smtp' provider credential in pipelines)", inputSchema: toolInputSchemas["flowmind.email.send"]!, outputSchema: z.object({ messageId: z.string() }), implemented: true },
  { name: "flowmind.slack.message", category: "Communication", description: "Post message to Slack channel", inputSchema: toolInputSchemas["flowmind.slack.message"]!, outputSchema: z.object({ ts: z.string(), channel: z.string() }), implemented: true },
  { name: "flowmind.github.issue", category: "Project", description: "Create or update GitHub issue", inputSchema: toolInputSchemas["flowmind.github.issue"]!, outputSchema: z.object({ id: z.number(), url: z.string(), number: z.number() }), implemented: true },
  { name: "flowmind.notion.page", category: "Project", description: "Create or update Notion page", inputSchema: toolInputSchemas["flowmind.notion.page"]!, outputSchema: z.object({ id: z.string(), url: z.string() }), implemented: true },
  { name: "flowmind.memory.search", category: "AI", description: "Search agent memories via vector + FTS", inputSchema: toolInputSchemas["flowmind.memory.search"]!, outputSchema: z.array(z.object({ id: z.string(), content: z.string(), score: z.number() })), implemented: true },
  { name: "flowmind.skill.run", category: "AI", description: "Execute a stored FlowMind skill", inputSchema: toolInputSchemas["flowmind.skill.run"]!, outputSchema: z.unknown(), implemented: true },
  { name: "flowmind.pipeline.trigger", category: "AI", description: "Trigger a workflow pipeline by ID", inputSchema: toolInputSchemas["flowmind.pipeline.trigger"]!, outputSchema: z.object({ runId: z.string(), status: z.string() }), implemented: true },
  { name: "flowmind.image.generate", category: "Media", description: "Generate an image with owner-scoped Hugging Face inference", inputSchema: toolInputSchemas["flowmind.image.generate"]!, outputSchema: z.object({ url: z.string(), format: z.string() }), implemented: true },
  { name: "flowmind.audio.transcribe", category: "Media", description: "Unavailable until a bounded tenant attachment capability is configured", inputSchema: toolInputSchemas["flowmind.audio.transcribe"]!, outputSchema: z.object({ text: z.string(), segments: z.array(z.unknown()) }), implemented: false },
]

export class McpServerRegistry {
  private servers: Map<string, McpServerConfig> = new Map()
  private builtInTools: Map<string, BuiltInTool> = new Map()

  constructor() {
    for (const tool of BUILT_IN_TOOLS) {
      this.builtInTools.set(tool.name, tool)
    }
  }

  register(server: McpServerConfig): void {
    this.servers.set(server.id, server)
  }

  unregister(serverId: string): void {
    this.servers.delete(serverId)
  }

  getServer(serverId: string): McpServerConfig | undefined {
    return this.servers.get(serverId)
  }

  listServers(): McpServerConfig[] {
    return Array.from(this.servers.values())
  }

  getBuiltInTool(name: string): BuiltInTool | undefined {
    return this.builtInTools.get(name)
  }

  listBuiltInTools(): BuiltInTool[] {
    return Array.from(this.builtInTools.values())
  }

  isBuiltIn(name: string): boolean {
    return this.builtInTools.has(name)
  }
}

// McpConnectionState and McpConnectionPool are re-exported from "./mcp-client" above.

export class McpToolRouter {
  private toolServerMap: Map<string, Set<string>> = new Map()

  register(toolName: string, serverId: string): void {
    const serverIds = this.toolServerMap.get(toolName) ?? new Set<string>()
    serverIds.add(serverId)
    this.toolServerMap.set(toolName, serverIds)
  }

  unregister(toolName: string): void {
    this.toolServerMap.delete(toolName)
  }

  unregisterServer(serverId: string): void {
    for (const [toolName, serverIds] of this.toolServerMap) {
      serverIds.delete(serverId)
      if (serverIds.size === 0) this.toolServerMap.delete(toolName)
    }
  }

  listServerIds(toolName: string): string[] {
    return Array.from(this.toolServerMap.get(toolName) ?? [])
  }

  resolve(toolName: string, serverId?: string): string | undefined {
    const serverIds = this.toolServerMap.get(toolName)
    if (!serverIds) return undefined
    if (serverId) return serverIds.has(serverId) ? serverId : undefined
    if (serverIds.size !== 1) return undefined
    return serverIds.values().next().value as string | undefined
  }

  validate(tool: BuiltInTool, args: unknown): { success: boolean; data?: unknown; error?: string } {
    const result = tool.inputSchema.safeParse(args)
    if (result.success) {
      return { success: true, data: result.data }
    }
    return { success: false, error: result.error.message }
  }
}

export type TokenStore = {
  getToken(userId: string, provider: string): Promise<OAuthToken | null>
  setToken(userId: string, provider: string, token: OAuthToken): Promise<void>
  refreshToken(userId: string, provider: string): Promise<OAuthToken>
}

export type McpExecutorContext = {
  workspace?: TenantWorkspace
  contextEngine?: {
    search(query: { text: string; userId: string; topK?: number; filters?: Record<string, unknown> }): Promise<Array<{ id: string; content: string; score: number; metadata: Record<string, unknown> }>>
  }
  skillEngine?: {
    execute(skillId: string, context: { userId: string; input: string; sessionId?: string }): Promise<{ output: string; success: boolean; durationMs: number }>
  }
  triggerPipeline?: (args: { pipelineId: string; input?: Record<string, unknown>; userId: string }) => Promise<{ runId: string; status: string }>
  mediaProvider?: (userId: string) => MediaProvider
}

export type McpExecutionCapabilities = {
  readonly workspace?: TenantWorkspace
  readonly externalServerId?: string
  readonly ownerContext?: McpAuthenticatedOwnerContext
}

export type McpAuthenticatedOwnerContext = {
  readonly ownerId: string
  readonly resolveServer: (serverId: string) => Promise<McpServerConfig | null>
}

const WORKSPACE_FILE_TOOLS = new Set([
  "flowmind.files.read",
  "flowmind.files.write",
  "flowmind.files.search",
])

export function requiresMcpWorkspace(toolName: string): boolean {
  return WORKSPACE_FILE_TOOLS.has(toolName)
}

function requireOwnerWorkspace(userId: string, workspace: TenantWorkspace | undefined): TenantWorkspace {
  if (!(workspace instanceof TenantWorkspace)) {
    throw new WorkspaceError("CONFINEMENT_UNAVAILABLE", "MCP file operation requires an owner-bound workspace capability")
  }
  if (workspace.ownerId !== userId) {
    throw new WorkspaceError("INVALID_OWNER", "MCP workspace does not belong to the execution owner")
  }
  return workspace
}

function rejectUnboundedTool(toolName: string): never {
  throw new WorkspaceError(
    "CONFINEMENT_UNAVAILABLE",
    `Tool ${toolName} is unavailable without a verified bounded execution capability`,
  )
}

// In-memory store for pending OAuth sessions (short-lived, lost on restart)
const pendingOAuthSessions = new Map<string, { provider: string; codeVerifier: string; userId: string; expiresAt: number }>()

function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString("base64url")
}

function generateCodeChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url")
}

function generateState(): string {
  return crypto.randomBytes(16).toString("hex")
}

export class McpExecutor {
  private registry: McpServerRegistry
  private connectionPool: McpConnectionPool
  private toolRouter: McpToolRouter
  private tokenStore: TokenStore
  private context: McpExecutorContext

  constructor(
    registry: McpServerRegistry,
    connectionPool: McpConnectionPool,
    toolRouter: McpToolRouter,
    tokenStore: TokenStore,
    context: McpExecutorContext = {},
  ) {
    this.registry = registry
    this.connectionPool = connectionPool
    this.toolRouter = toolRouter
    this.tokenStore = tokenStore
    this.context = context
  }

  async execute(
    toolName: string,
    args: unknown,
    userId: string,
    capabilities: McpExecutionCapabilities = {},
  ): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const tool = this.registry.getBuiltInTool(toolName)
    if (!tool) {
      return this.executeExternalTool(toolName, args, userId, capabilities)
    }

    const validation = this.toolRouter.validate(tool, args)
    if (!validation.success) {
      return { success: false, error: validation.error }
    }

    try {
      const result = await this.runBuiltInTool(toolName, validation.data!, userId, capabilities.workspace ?? this.context.workspace)
      return { success: true, data: result }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async initiateOAuthFlow(
    provider: string,
    redirectUri: string,
    userId: string,
  ): Promise<{ url: string; state: string }> {
    const config = OAUTH_PROVIDERS[provider]
    if (!config) {
      throw new Error(`Unknown OAuth provider: ${provider}`)
    }

    const clientId = getClientId(provider)
    if (!clientId) {
      throw new Error(`No client ID configured for ${provider}`)
    }

    const state = generateState()
    const codeVerifier = config.pkce ? generateCodeVerifier() : ""
    const codeChallenge = codeVerifier ? generateCodeChallenge(codeVerifier) : ""

    const params: Record<string, string> = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: config.scopes.join(" "),
      state,
    }

    if (config.pkce && codeChallenge) {
      params.code_challenge = codeChallenge
      params.code_challenge_method = "S256"
    }

    const authUrl = `${config.authUrl}?${new URLSearchParams(params).toString()}`

    pendingOAuthSessions.set(state, {
      provider,
      codeVerifier,
      userId,
      expiresAt: Date.now() + 600_000, // 10 min expiry
    })

    // Clean expired sessions periodically
    if (pendingOAuthSessions.size % 10 === 0) {
      for (const [key, session] of pendingOAuthSessions) {
        if (session.expiresAt < Date.now()) pendingOAuthSessions.delete(key)
      }
    }

    return { url: authUrl, state }
  }

  async handleOAuthCallback(
    code: string,
    state: string,
  ): Promise<OAuthToken> {
    const session = pendingOAuthSessions.get(state)
    if (!session) {
      throw new Error("OAuth session expired or invalid state parameter")
    }
    if (session.expiresAt < Date.now()) {
      pendingOAuthSessions.delete(state)
      throw new Error("OAuth session has expired")
    }

    const config = OAUTH_PROVIDERS[session.provider]
    if (!config) {
      throw new Error(`Unknown OAuth provider: ${session.provider}`)
    }

    const clientId = getClientId(session.provider) ?? ""
    const clientSecret = getClientSecret(session.provider) ?? ""

    const body: Record<string, string> = {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: `${process.env.APP_URL ?? "http://localhost:3000"}/mcp/oauth/callback`,
    }

    if (config.pkce && session.codeVerifier) {
      body.code_verifier = session.codeVerifier
    } else {
      body.client_secret = clientSecret
    }

    const tokenRes = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    })

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text()
      throw new Error(`Token exchange failed: ${tokenRes.status} ${errBody}`)
    }

    const tokenData = await tokenRes.json() as Record<string, unknown>
    const accessToken = (tokenData.access_token ?? tokenData.accessToken) as string
    const refreshToken = (tokenData.refresh_token ?? tokenData.refreshToken) as string | undefined
    const expiresIn = (tokenData.expires_in ?? tokenData.expiresIn ?? 3600) as number
    const scopes = ((tokenData.scope ?? tokenData.scopes) as string ?? config.scopes.join(" ")).split(" ").filter(Boolean)

    if (!accessToken) {
      throw new Error("No access token in response")
    }

    pendingOAuthSessions.delete(state)

    // Persist to DB
    await prisma.mcpToken.upsert({
      where: { id: `${session.userId}_${session.provider}` },
      update: {
        accessToken,
        refreshToken: refreshToken ?? null,
        scope: scopes.join(" "),
        expiresAt: new Date(Date.now() + (expiresIn as number) * 1000),
      },
      create: {
        id: `${session.userId}_${session.provider}`,
        userId: session.userId,
        provider: session.provider,
        accessToken,
        refreshToken: refreshToken ?? null,
        scope: scopes.join(" "),
        expiresAt: new Date(Date.now() + (expiresIn as number) * 1000),
      },
    })

    return {
      accessToken,
      refreshToken,
      expiresAt: new Date(Date.now() + (expiresIn as number) * 1000),
      scopes: scopes as string[],
    }
  }

  async getStoredToken(userId: string, provider: string): Promise<OAuthToken | null> {
    const record = await prisma.mcpToken.findFirst({
      where: { userId, provider },
    })
    if (!record) return null
    return {
      accessToken: record.accessToken,
      refreshToken: record.refreshToken ?? undefined,
      expiresAt: record.expiresAt ?? new Date(0),
      scopes: record.scope.split(" ").filter(Boolean),
    }
  }

  private async sendEmail(args: { to: string; subject: string; body: string; html?: string }, userId: string): Promise<{ messageId: string }> {
    // Per-user SMTP provider credential (provider type "smtp") takes precedence over env fallback.
    let config: { host: string; port: number; user?: string; pass?: string; from?: string; secure: boolean } | null = null
    try {
      const cred = await prisma.providerCredential.findFirst({ where: { userId, provider: "smtp" } })
      if (cred) {
        const { decryptSmtp } = await import("./smtp-cred")
        config = decryptSmtp(cred.encryptedValue)
      }
    } catch {
      config = null
    }
    if (!config) {
      const host = process.env.SMTP_HOST || ""
      const user = process.env.SMTP_USER || ""
      const pass = process.env.SMTP_PASS || ""
      if (!host) throw new Error("No SMTP configuration found (set SMTP_HOST or add an 'smtp' provider credential)")
      config = {
        host,
        port: parseInt(process.env.SMTP_PORT || "587", 10),
        user: user || undefined,
        pass: pass || undefined,
        from: process.env.SMTP_FROM || "noreply@flowmind.ai",
        secure: process.env.SMTP_SECURE === "true",
      }
    }

    const nodemailer = await import("nodemailer")
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: config.user ? { user: config.user, pass: config.pass ?? "" } : undefined,
    })
    const info = await transporter.sendMail({
      from: config.from ?? "noreply@flowmind.ai",
      to: args.to,
      subject: args.subject,
      text: args.body,
      html: args.html,
    })
    return { messageId: String(info.messageId) }
  }

  private async runBuiltInTool(toolName: string, args: any, userId: string, workspace?: TenantWorkspace): Promise<unknown> {
    switch (toolName) {
      case "flowmind.files.read": {
        const ownerWorkspace = requireOwnerWorkspace(userId, workspace)
        const relativePath: RelativePath = ownerWorkspace.relativePath(args.path)
        const content = await ownerWorkspace.readText(relativePath)
        return { content, path: relativePath, size: content.length }
      }
      case "flowmind.files.write": {
        const ownerWorkspace = requireOwnerWorkspace(userId, workspace)
        const relativePath: RelativePath = ownerWorkspace.relativePath(args.path)
        await ownerWorkspace.writeFile(relativePath, args.content)
        return { written: true, path: relativePath, size: args.content.length }
      }
      case "flowmind.files.search": {
        const ownerWorkspace = requireOwnerWorkspace(userId, workspace)
        const entries = await ownerWorkspace.listFiles()
        const files: string[] = []
        for (const entry of entries) {
          if (entry.kind !== "file") continue
          const content = await ownerWorkspace.readText(entry.path)
          if (content.includes(args.query)) files.push(entry.path)
        }
        return { query: args.query, files, count: files.length }
      }
      case "flowmind.web.fetch": {
        const res = await fetch(args.url, { signal: AbortSignal.timeout(10000) })
        const body = await res.text()
        return { status: res.status, body, headers: Object.fromEntries(res.headers.entries()) }
      }
      case "flowmind.web.search": {
        const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(args.query)}`, {
          headers: { "User-Agent": "FlowMind/1.0" },
          signal: AbortSignal.timeout(10000),
        })
        const html = await res.text()
        const results: Array<{ title: string; url: string; snippet: string }> = []
        const titleRegex = /<a[^>]+class="result__a"[^>]*>([\s\S]*?)<\/a>/g
        const snippetRegex = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g
        let m
        while ((m = titleRegex.exec(html)) !== null) {
          const title = m[1]!.replace(/<[^>]+>/g, "").trim()
          const urlMatch = m[0].match(/href="([^"]+)"/)
          results.push({ title, url: urlMatch ? urlMatch[1]! : "", snippet: "" })
        }
        let i = 0
        while ((m = snippetRegex.exec(html)) !== null && i < results.length) {
          results[i]!.snippet = m[1]!.replace(/<[^>]+>/g, "").trim()
          i++
        }
        return results.slice(0, 8)
      }
      case "flowmind.code.execute": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.code.lint": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.git.diff": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.git.commit": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.memory.search": {
        if (!this.context.contextEngine) {
          throw new Error("flowmind.memory.search requires a context engine (not injected)")
        }
        const results = await this.context.contextEngine.search({
          text: args.query,
          userId,
          topK: args.limit ?? 5,
        })
        return {
          query: args.query,
          count: results.length,
          results: results.map((r) => ({ id: r.id, content: r.content, score: r.score })),
        }
      }
      case "flowmind.db.query": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.skill.run": {
        if (!this.context.skillEngine) {
          throw new Error("flowmind.skill.run requires a skill engine (not injected)")
        }
        const input = args.input ? JSON.stringify(args.input) : ""
        return this.context.skillEngine.execute(args.skillId, { userId, input })
      }
      case "flowmind.pipeline.trigger": {
        if (!this.context.triggerPipeline) {
          throw new Error("flowmind.pipeline.trigger requires a pipeline trigger (not injected)")
        }
        return this.context.triggerPipeline({ pipelineId: args.pipelineId, input: args.input ?? {}, userId })
      }
      case "flowmind.image.generate": {
        if (!this.context.mediaProvider) throw new Error("An owner-scoped media provider is required")
        const image = await this.context.mediaProvider(userId).generateImage(args.prompt, args.model)
        if (!image.url.startsWith("data:image/")) throw new Error("Image inference returned no image")
        return image
      }
      case "flowmind.audio.transcribe": {
        rejectUnboundedTool(toolName)
      }
      case "flowmind.git.pr": {
        const token = process.env.GITHUB_TOKEN ?? ""
        if (!token) {
          throw new Error("flowmind.git.pr requires GITHUB_TOKEN to be set")
        }
        if (!/^[\w.-]+\/[\w.-]+$/.test(args.repoPath)) {
          throw new Error("flowmind.git.pr repoPath must be an 'owner/repo' GitHub slug")
        }
        const res = await fetch(`https://api.github.com/repos/${args.repoPath}/pulls`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/vnd.github+json" },
          body: JSON.stringify({ title: args.title, head: args.head, base: args.base, body: args.body ?? "" }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) {
          const errText = await res.text().catch(() => "unknown error")
          throw new Error(`GitHub API error ${res.status}: ${errText.slice(0, 200)}`)
        }
        const data = (await res.json()) as { html_url: string; number: number }
        return { url: data.html_url, number: data.number }
      }
      case "flowmind.github.issue": {
        const token = process.env.GITHUB_TOKEN ?? ""
        if (!token) {
          throw new Error("flowmind.github.issue requires GITHUB_TOKEN to be set")
        }
        const action = args.action ?? "create"
        if (action === "create") {
          const res = await fetch(`https://api.github.com/repos/${args.repo}/issues`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/vnd.github+json" },
            body: JSON.stringify({ title: args.title, body: args.body ?? "", labels: args.labels ?? [] }),
            signal: AbortSignal.timeout(15_000),
          })
          if (!res.ok) {
            const errText = await res.text().catch(() => "unknown error")
            throw new Error(`GitHub API error ${res.status}: ${errText.slice(0, 200)}`)
          }
          const data = (await res.json()) as { id: number; html_url: string; number: number }
          return { id: data.id, url: data.html_url, number: data.number }
        }
        if (!args.issueNumber) {
          throw new Error("flowmind.github.issue update requires issueNumber")
        }
        const res = await fetch(`https://api.github.com/repos/${args.repo}/issues/${args.issueNumber}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/vnd.github+json" },
          body: JSON.stringify({ title: args.title, body: args.body ?? "" }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) {
          const errText = await res.text().catch(() => "unknown error")
          throw new Error(`GitHub API error ${res.status}: ${errText.slice(0, 200)}`)
        }
        const data = (await res.json()) as { id: number; html_url: string; number: number }
        return { id: data.id, url: data.html_url, number: data.number }
      }
      case "flowmind.slack.message": {
        const token = process.env.SLACK_BOT_TOKEN ?? ""
        if (!token) {
          throw new Error("flowmind.slack.message requires SLACK_BOT_TOKEN to be set")
        }
        const res = await fetch("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ channel: args.channel, text: args.text, blocks: args.blocks }),
          signal: AbortSignal.timeout(10_000),
        })
        const data = (await res.json()) as { ok: boolean; error?: string; ts?: string; channel?: string }
        if (!data.ok) {
          throw new Error(`Slack API error: ${data.error ?? "unknown"}`)
        }
        return { ts: data.ts ?? "", channel: data.channel ?? args.channel }
      }
      case "flowmind.notion.page": {
        const token = process.env.NOTION_TOKEN ?? ""
        if (!token) {
          throw new Error("flowmind.notion.page requires NOTION_TOKEN to be set")
        }
        const children = args.content && args.content.length > 0
          ? args.content
          : [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: args.title } }] } }]
        const res = await fetch("https://api.notion.com/v1/pages", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Notion-Version": "2022-06-28" },
          body: JSON.stringify({
            parent: { page_id: args.parentId },
            properties: { title: { title: [{ text: { content: args.title } }] } },
            children,
          }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) {
          const errText = await res.text().catch(() => "unknown error")
          throw new Error(`Notion API error ${res.status}: ${errText.slice(0, 200)}`)
        }
        const data = (await res.json()) as { id: string; url: string }
        return { id: data.id, url: data.url }
      }
      case "flowmind.email.send":
        return this.sendEmail(args, userId)
      default:
        throw new Error(`Tool ${toolName} is not implemented`)
    }
  }

  private async executeExternalTool(
    toolName: string,
    args: unknown,
    authenticatedOwnerId: string,
    capabilities: McpExecutionCapabilities,
  ): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const serverId = capabilities.externalServerId
    const ownerContext = capabilities.ownerContext
    if (!serverId || !ownerContext) {
      const serverIds = this.toolRouter.listServerIds(toolName)
      if (serverIds.length > 1) {
        return {
          success: false,
          error: `Tool '${toolName}' is ambiguous across MCP servers; an owner-qualified MCP server capability is required`,
        }
      }
      return { success: false, error: `Tool '${toolName}' requires an owner-qualified MCP server capability` }
    }
    if (!ownerContext.ownerId || ownerContext.ownerId !== authenticatedOwnerId) {
      return { success: false, error: `Tool '${toolName}' has no matching authenticated MCP owner context` }
    }

    const server = await ownerContext.resolveServer(serverId)
    if (!server) {
      return { success: false, error: `MCP server '${serverId}' is no longer available for this owner` }
    }
    if (server.ownerId !== ownerContext.ownerId) {
      return { success: false, error: `MCP server '${server.id}' is not owned by the authenticated MCP owner` }
    }
    if (!server.enabled) {
      return { success: false, error: `MCP server '${server.name}' is disabled` }
    }
    if (!this.toolRouter.resolve(toolName, server.id)) {
      return { success: false, error: `Tool '${toolName}' is not registered on MCP server '${server.name}'` }
    }

    try {
      const result = await this.connectionPool.callTool(server, toolName, (args ?? {}) as Record<string, unknown>)
      if (!result.success) {
        return { success: false, error: result.content }
      }
      return { success: true, data: { content: result.content, structuredContent: result.structuredContent } }
    } catch (err) {
      return { success: false, error: mcpErrorMessage(err) }
    }
  }
}
