import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { InferenceProviderError, ProviderCredentialError } from "@flowmind/llm-router"
import type { MediaProvider } from "@flowmind/pipeline-engine"

vi.mock("@flowmind/db", () => ({ prisma: { providerCredential: {} } }))
vi.mock("../lib/config", () => ({ config: { allowOperatorInferenceFallback: false } }))
import { buildMediaProvider } from "../services/provider-media"

const secret = "fixture-media-secret-never-echo"
const keyByOwner = new Map<string, string>()
const resolve = vi.fn(async (owner: string, provider: string) => {
  const key = keyByOwner.get(owner)
  if (!key) throw new ProviderCredentialError("MISSING_CREDENTIAL")
  return { providerId: provider, source: "personal" as const, apiKey: key }
})
const imageResponse = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } })
beforeEach(() => { resolve.mockClear(); keyByOwner.clear(); keyByOwner.set("alice", secret); keyByOwner.set("bob", "fixture-bob-media") })
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("fresh owner-scoped remote media inference", () => {
  it("does not acquire a key until dispatch and refreshes after rotation/removal", async () => {
    const media = buildMediaProvider("alice", { resolve })
    const bob = buildMediaProvider("bob", { resolve })
    expect(resolve).not.toHaveBeenCalled()
    expect(JSON.stringify(media)).not.toContain(secret)
    const network = vi.fn(async (_url: string, _init: RequestInit) => imageResponse())
    vi.stubGlobal("fetch", network)
    await Promise.all([media.generateImage("alice prompt"), bob.generateImage("bob prompt")])
    const first = network.mock.calls.map(([, init]) => new Headers(init.headers).get("authorization"))
    expect(first.sort()).toEqual([`Bearer ${secret}`, "Bearer fixture-bob-media"].sort())
    keyByOwner.set("alice", "fixture-alice-rotated")
    expect(await media.generateImage("next prompt")).toEqual({ url: "data:image/png;base64,AQID", format: "png" })
    expect(new Headers(network.mock.calls[2]![1].headers).get("authorization")).toBe("Bearer fixture-alice-rotated")
    keyByOwner.delete("alice")
    await expect(media.generateImage("removed")).rejects.toMatchObject({ code: "MISSING_CREDENTIAL" })
    expect(network).toHaveBeenCalledTimes(3)
    expect(resolve).toHaveBeenLastCalledWith("alice", "huggingface-inference")
  })
  it("uses remote HF auth for audio without putting the key in URL/body", async () => {
    const network = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ text: "fixture transcript" })))
    vi.stubGlobal("fetch", network)
    const audio = new Uint8Array([1, 2, 3])
    expect(await buildMediaProvider("alice", { resolve }).transcribeAudio(audio)).toBe("fixture transcript")
    const [url, request] = network.mock.calls[0]!
    expect(url).toBe("https://api-inference.huggingface.co/models/openai/whisper-large-v3")
    expect(new Headers(request.headers).get("authorization")).toBe(`Bearer ${secret}`)
    expect(request.body).toEqual(audio)
    expect(url).not.toContain(secret)
    expect(JSON.stringify(request.body)).not.toContain(secret)
  })
  it.each(["generateImage", "transcribeAudio"] as const)("does not bypass missing/corrupt credentials with HF_TOKEN for %s", async (method) => {
    vi.stubEnv("HF_TOKEN", "operator-must-not-bypass")
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    const credentials = { resolve: vi.fn().mockRejectedValue(new ProviderCredentialError("UNREADABLE_CREDENTIAL")) }
    const media = buildMediaProvider("alice", credentials)
    const request = method === "generateImage" ? media.generateImage("fixture") : media.transcribeAudio(new Uint8Array([1]))
    await expect(request).rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    expect(network).not.toHaveBeenCalled()
  })
  it.each(["generateImage", "transcribeAudio"] as const)("sanitizes upstream status/body/cause for %s", async (method) => {
    const response = new Response(JSON.stringify({ error: secret }), { status: 401 })
    const read = vi.spyOn(response, "text")
    const canceled = vi.spyOn(response.body!, "cancel")
    vi.stubGlobal("fetch", vi.fn(async () => response))
    const media = buildMediaProvider("alice", { resolve })
    const request = method === "generateImage" ? media.generateImage("fixture") : media.transcribeAudio(new Uint8Array([1]))
    const error: unknown = await request.catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", status: 401 })
    expect(error).not.toHaveProperty("cause")
    expect(String(error)).not.toContain(secret)
    expect(read).not.toHaveBeenCalled()
    expect(canceled).toHaveBeenCalledTimes(1)
  })
  it("sanitizes network exceptions that echo the credential", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(`request ${secret} failed`)))
    await expect(buildMediaProvider("alice", { resolve }).generateImage("fixture")).rejects.toEqual(new InferenceProviderError("UPSTREAM_ERROR"))
  })
  it.each(["", " ", "x".repeat(100_001)])("rejects invalid image prompts without resolving or dispatching", async (prompt) => {
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    await expect(buildMediaProvider("alice", { resolve }).generateImage(prompt)).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(resolve).not.toHaveBeenCalled()
    expect(network).not.toHaveBeenCalled()
  })
  it("rejects an unsupported image model instead of silently choosing a different paid model", async () => {
    await expect(buildMediaProvider("alice", { resolve }).generateImage("fixture", "another-model")).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" })
    expect(resolve).not.toHaveBeenCalled()
  })
  it("rejects empty audio without resolving or dispatching", async () => {
    await expect(buildMediaProvider("alice", { resolve }).transcribeAudio(new Uint8Array())).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(resolve).not.toHaveBeenCalled()
  })
  it.each([{}, { text: "" }, { text: " " }, { text: "ignored", error: secret }])("does not accept an empty/error transcription as success", async (body) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))))
    const error: unknown = await buildMediaProvider("alice", { resolve }).transcribeAudio(new Uint8Array([1])).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(InferenceProviderError)
    expect(String(error)).not.toContain(secret)
  })
  it.each([new Response("", { headers: { "Content-Type": "image/png" } }), new Response(JSON.stringify({ error: secret }), { headers: { "Content-Type": "application/json" } })])("does not return an empty or non-image body as a successful image", async (response) => {
    vi.stubGlobal("fetch", vi.fn(async () => response))
    await expect(buildMediaProvider("alice", { resolve }).generateImage("fixture")).rejects.toBeInstanceOf(InferenceProviderError)
  })
  it("bounds media response bytes and closes the reader on rejection", async () => {
    const canceled = vi.fn()
    const bytes = new Uint8Array(8 * 1024 * 1024)
    const body = new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < 5; i++) controller.enqueue(bytes) }, cancel: canceled })
    const response = new Response(body, { headers: { "Content-Type": "image/png" } })
    vi.stubGlobal("fetch", vi.fn(async () => response))
    await expect(buildMediaProvider("alice", { resolve }).generateImage("fixture")).rejects.toMatchObject({ code: "UPSTREAM_ERROR" })
    expect(canceled).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
  })
  it("exposes only the media output contract", () => {
    const media: MediaProvider = buildMediaProvider("alice", { resolve })
    expect(Object.keys(media)).toEqual(["generateImage", "transcribeAudio"])
    expect(JSON.stringify(media)).not.toContain(secret)
  })
})
