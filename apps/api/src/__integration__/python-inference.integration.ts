import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { prisma } from "@flowmind/db"
import { z } from "zod"
import { config } from "../lib/config"
import { closeRedis } from "../lib/redis"
import { providerCredentials } from "../services/provider-credentials"
import { createIdentityFixture, createIntegrationServer } from "./fixtures"

const probeEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("ready") }).strict(),
  z.object({ event: z.literal("tool") }).strict(),
  z.object({ event: z.literal("result"), data: z.unknown() }).strict(),
  z.object({ event: z.literal("error"), code: z.string(), message: z.string() }).strict(),
])
type ProbeEvent = z.infer<typeof probeEventSchema>
const runtimeDirectory = fileURLToPath(new URL("../../../../packages/agent-runtime/", import.meta.url))

class PythonProbe {
  readonly records: string[] = []
  private readonly child: ChildProcessWithoutNullStreams
  private readonly events: ProbeEvent[] = []
  private ended = false
  private readonly waiters: Array<{ resolve: (event: ProbeEvent) => void; reject: (error: Error) => void }> = []
  private readonly exit: Promise<void>

  constructor(apiUrl: string, token: string) {
    this.child = spawn("python", ["-u", "tests/fixtures/bridge_probe.py"], {
      cwd: runtimeDirectory,
      env: { PATH: process.env.PATH, PYTHONPATH: runtimeDirectory, FLOWMIND_API_URL: apiUrl, AGENT_API_KEY: token, QDRANT_URL: "" },
      stdio: "pipe",
    })
    const fail = () => { this.ended = true; for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("Owned Python probe ended unexpectedly")) }
    this.exit = new Promise((resolve) => { this.child.once("exit", () => { fail(); resolve() }); this.child.once("error", () => { fail(); resolve() }) })
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.records.push(line)
      let value: unknown
      try { value = JSON.parse(line) } catch { fail(); return }
      const parsed = probeEventSchema.safeParse(value)
      if (!parsed.success) { fail(); return }
      const waiter = this.waiters.shift()
      if (waiter) waiter.resolve(parsed.data)
      else this.events.push(parsed.data)
    })
    this.child.stderr.on("data", (data: Buffer) => { this.records.push(data.toString()) })
  }

  next(): Promise<ProbeEvent> {
    const event = this.events.shift()
    if (event) return Promise.resolve(event)
    if (this.ended) return Promise.reject(new Error("Owned Python probe ended unexpectedly"))
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }) })
  }

  dispatch(input: { mode: "complete" | "stream" | "agent"; userId: string }) {
    this.child.stdin.write(`${JSON.stringify(input)}\n`)
    return this.next()
  }

  resume() {
    this.child.stdin.write('{"continue":true}\n')
    return this.next()
  }

  async stop() {
    this.child.stdin.end()
    const timeout = setTimeout(() => { this.child.kill("SIGTERM") }, 2000)
    await this.exit
    clearTimeout(timeout)
  }
}

let server: Awaited<ReturnType<typeof createIntegrationServer>>
let apiUrl: string
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let probes: PythonProbe[] = []
let alice: PythonProbe
let bob: PythonProbe

async function createProbe(token = config.internalApiKey!) {
  const probe = new PythonProbe(apiUrl, token)
  probes.push(probe)
  expect(await probe.next()).toEqual({ event: "ready" })
  return probe
}

beforeAll(async () => { server = await createIntegrationServer(); apiUrl = await server.listen({ host: "127.0.0.1", port: 0 }) })
beforeEach(async () => { identities = await createIdentityFixture(); probes = []; [alice, bob] = await Promise.all([createProbe(), createProbe()]) })
afterEach(async () => { await Promise.all(probes.map((probe) => probe.stop())); vi.restoreAllMocks(); await identities.dispose() })
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

function fixtureResponse(content: string, stream = false) {
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  return new Response(stream
    ? `data: ${JSON.stringify({ model: "custom-model", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`
    : JSON.stringify({ model: "custom-model", choices: [{ message: { content }, finish_reason: "stop" }], usage }))
}

describe("real Python-to-API encrypted owner inference", () => {
  it("isolates interleaved complete and streaming calls, then refreshes rotation and deletion", async () => {
    const keyA = `python-A-${identities.fixtureId}`, keyB = `python-B-${identities.fixtureId}`, rotated = `python-rotated-${identities.fixtureId}`
    await providerCredentials.save(identities.alice.id, "openai", keyA)
    await providerCredentials.save(identities.bob.id, "openai", keyB)
    const observed: string[] = []
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions")
      observed.push(new Headers(init?.headers).get("authorization") ?? "")
      return fixtureResponse("Fixture answer", (JSON.parse(String(init?.body)) as { stream?: boolean }).stream)
    })
    for (const mode of ["complete", "stream"] as const) {
      const responses = await Promise.all([alice.dispatch({ mode, userId: identities.alice.id }), bob.dispatch({ mode, userId: identities.bob.id })])
      expect(responses.every((response) => response.event === "result")).toBe(true)
      if (mode === "stream") for (const response of responses) {
        expect(response.event === "result" && z.array(z.object({ type: z.string() })).parse(response.data).filter((chunk) => chunk.type === "done")).toHaveLength(1)
      }
    }
    expect(observed.filter((header) => header === `Bearer ${keyA}`)).toHaveLength(2)
    expect(observed.filter((header) => header === `Bearer ${keyB}`)).toHaveLength(2)
    await providerCredentials.save(identities.alice.id, "openai", rotated)
    expect((await alice.dispatch({ mode: "stream", userId: identities.alice.id })).event).toBe("result")
    expect(observed.at(-1)).toBe(`Bearer ${rotated}`)
    await providerCredentials.remove(identities.alice.id, "openai")
    expect(await alice.dispatch({ mode: "complete", userId: identities.alice.id })).toMatchObject({ event: "error", code: "MISSING_CREDENTIAL" })
    expect(fetch).toHaveBeenCalledTimes(5)
    expect((await bob.dispatch({ mode: "stream", userId: identities.bob.id })).event).toBe("result")
    expect(observed.at(-1)).toBe(`Bearer ${keyB}`)
    for (const key of [keyA, keyB, rotated, config.internalApiKey!]) expect(probes.flatMap((probe) => probe.records).join("")).not.toContain(key)
  })

  it.each(["rotate", "remove"] as const)("refreshes actual encrypted credentials after a Python agent tool step: %s", async (operation) => {
    const key = `python-agent-${identities.fixtureId}`, rotated = `python-agent-rotated-${identities.fixtureId}`
    await providerCredentials.save(identities.alice.id, "openai", key)
    const observed: string[] = []
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions")
      observed.push(new Headers(init?.headers).get("authorization") ?? "")
      expect((JSON.parse(String(init?.body)) as { stream?: boolean }).stream).toBe(true)
      return fixtureResponse(observed.length === 1 ? '<tool name="read">\nfilePath: /fixture/local\n</tool>' : "Final answer", true)
    })
    expect(await alice.dispatch({ mode: "agent", userId: identities.alice.id })).toEqual({ event: "tool" })
    if (operation === "rotate") await providerCredentials.save(identities.alice.id, "openai", rotated)
    else await providerCredentials.remove(identities.alice.id, "openai")
    const result = await alice.resume()
    if (operation === "rotate") {
      expect(result.event === "result" && result.data).toBe("Final answer\n\n--- Tool Results ---\n- read: Fixture tool completed")
      expect(observed).toEqual([`Bearer ${key}`, `Bearer ${rotated}`])
    } else {
      expect(result).toMatchObject({ event: "error", code: "MISSING_CREDENTIAL" })
      expect(fetch).toHaveBeenCalledTimes(1)
    }
    for (const secret of [key, rotated]) expect(alice.records.join("")).not.toContain(secret)
  })

  it("keeps corrupt credentials and upstream secret-echo errors safe across the real language boundary", async () => {
    const key = `python-secret-${identities.fixtureId}`
    await prisma.providerCredential.create({ data: { userId: identities.alice.id, provider: "openai", encryptedValue: "corrupt" } })
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(`Provider failure echoes ${key}`, { status: 401 }))
    expect(await alice.dispatch({ mode: "stream", userId: identities.alice.id })).toMatchObject({ event: "error", code: "UNREADABLE_CREDENTIAL" })
    expect(fetch).not.toHaveBeenCalled()
    await providerCredentials.save(identities.alice.id, "openai", key)
    for (const mode of ["complete", "stream"] as const) expect(await alice.dispatch({ mode, userId: identities.alice.id })).toMatchObject({ event: "error", code: "UPSTREAM_ERROR" })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(alice.records.join("")).not.toContain(key)
  })

  it("denies a Python caller without the configured backend token before any paid-provider request", async () => {
    const unauthorized = await createProbe("not-the-configured-backend-token")
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected provider request"))
    for (const mode of ["complete", "stream"] as const) expect(await unauthorized.dispatch({ mode, userId: identities.alice.id })).toMatchObject({ event: "error", code: "UNAUTHORIZED" })
    expect(fetch).not.toHaveBeenCalled()
  })
})
