import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { fileURLToPath } from "node:url"
import { McpConnectionPool } from "../index"
import type { McpServerConfig } from "../index"

vi.mock("@flowmind/db", () => ({ prisma: {} }))

const fixturePath = fileURLToPath(new URL("./fixtures/demo-mcp-server.mjs", import.meta.url))

const stdioConfig: McpServerConfig = {
  id: "demo-stdio",
  ownerId: "owner-a",
  name: "demo-stdio",
  transport: "stdio",
  command: process.execPath,
  args: [fixturePath],
  enabled: true,
}

describe("McpConnectionPool over stdio", () => {
  let pool: McpConnectionPool

  beforeAll(() => {
    vi.stubEnv("MCP_ALLOWED_COMMANDS", process.execPath)
    pool = new McpConnectionPool()
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await pool.disconnect("demo-stdio")
  })

  it("fails closed without spawning a host child process", async () => {
    await expect(pool.listTools(stdioConfig)).rejects.toThrow(/unavailable without a verified bounded worker capability/)
    expect(pool.listConnections()).toEqual([])
  })
})
