import Fastify from "fastify"
import { afterEach, describe, expect, it, vi } from "vitest"
import { appOrigin, setRefreshCookie } from "../lib/browser-auth"

afterEach(() => vi.unstubAllEnvs())

describe("production browser authentication policy", () => {
  it("requires HTTPS in production", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("APP_URL", "http://app.example.com")
    expect(() => appOrigin()).toThrow("HTTPS")
  })

  it.each(["file:///tmp/app", "https://user:password@app.example.com"])("rejects unsafe application origin %s", (url) => {
    vi.stubEnv("APP_URL", url)
    expect(() => appOrigin()).toThrow("HTTP(S) origin")
  })

  it("sets and clears a Secure, HttpOnly, host-only refresh cookie", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("APP_URL", "https://app.example.com")
    expect(appOrigin()).toBe("https://app.example.com")
    const server = Fastify()
    server.post("/issue", async (_request, reply) => { setRefreshCookie(reply, "test-credential"); return { ok: true } })
    server.post("/clear", async (_request, reply) => { setRefreshCookie(reply, null); return { ok: true } })
    try {
      for (const url of ["/issue", "/clear"]) {
        const response = await server.inject({ method: "POST", url })
        expect(response.statusCode).toBe(200)
        expect(response.headers["set-cookie"]).toContain("; Secure")
        expect(response.headers["set-cookie"]).toContain("HttpOnly; SameSite=Lax")
        expect(response.headers["set-cookie"]).not.toContain("Domain=")
        expect(response.headers["set-cookie"]).toContain(url === "/clear" ? "Max-Age=0" : "Max-Age=604800")
        expect(response.headers["cache-control"]).toBe("no-store")
      }
    } finally {
      await server.close()
    }
  })
})
