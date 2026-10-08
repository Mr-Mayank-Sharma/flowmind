import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prisma, type Prisma } from "@flowmind/db"
import { z } from "zod"
import type { PipelineGraph, PipelineNode } from "@flowmind/pipeline-engine"
import { createIdentityFixture, createIntegrationServer, login, rpc, rpcData } from "./fixtures"
import { closeRedis } from "../lib/redis"
import { getCronScheduler } from "../services/cron-scheduler"
import { getActiveRunController } from "../services/active-runs"
import { cleanupRunEmitter } from "../services/run-emitters"
import { ProviderCredentialService } from "../services/provider-credentials"
import { buildMediaProvider } from "../services/provider-media"

const scheduled = vi.hoisted(() => ({ callbacks: [] as Array<() => Promise<void>> }))
vi.mock("node-cron", () => ({ default: {
  validate: (expression: string) => expression === "*/5 * * * *",
  schedule: (_expression: string, callback: () => Promise<void>) => {
    scheduled.callbacks.push(callback)
    return { stop: vi.fn() }
  },
} }))

let server: Awaited<ReturnType<typeof createIntegrationServer>>
let identities: Awaited<ReturnType<typeof createIdentityFixture>>
let aliceToken: string
let bobToken: string
let audioPath: string
let pipelineIds: string[]
let groupIds: string[]
let jobIds: string[]
const requests: Array<{ url: string; authorization: string | null }> = []
const savedSchema = z.object({ success: z.literal(true) })
const nodeSchema = z.object({ error: z.string().optional(), output: z.unknown() })
const runSchema = z.object({ runId: z.string(), status: z.string() })

beforeAll(async () => { server = await createIntegrationServer() })
beforeEach(async () => {
  identities = await createIdentityFixture()
  aliceToken = (await login(server, identities.alice.email, identities.password)).token
  bobToken = (await login(server, identities.bob.email, identities.password)).token
  pipelineIds = []; groupIds = []; jobIds = []; requests.length = 0; scheduled.callbacks.length = 0
  audioPath = join(tmpdir(), `flowmind-inference-${identities.fixtureId}.bin`)
  await writeFile(audioPath, new Uint8Array([0, 1, 2]))
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input)
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") })
    if (url === "https://api.openai.com/v1/chat/completions") return new Response(JSON.stringify({
      model: "fixture-custom", choices: [{ message: { role: "assistant", content: "fixture summary" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }))
    if (url === "https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-dev") return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } })
    if (url === "https://api-inference.huggingface.co/models/openai/whisper-large-v3") return new Response(JSON.stringify({ text: "fixture transcript" }))
    throw new Error("Unexpected outbound request in the offline provider fixture")
  })
})
afterEach(async () => {
  getCronScheduler().stop()
  const runs = await prisma.pipelineRun.findMany({ where: { pipelineId: { in: pipelineIds } }, select: { id: true } })
  for (const run of runs) getActiveRunController(run.id)?.abort()
  const deadline = Date.now() + 2000
  while (runs.some((run) => getActiveRunController(run.id)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  for (const run of runs) { expect(getActiveRunController(run.id)).toBeUndefined(); cleanupRunEmitter(run.id) }
  await prisma.$transaction([
    prisma.cronJob.deleteMany({ where: { id: { in: jobIds } } }),
    prisma.pipelineRun.deleteMany({ where: { pipelineId: { in: pipelineIds } } }),
    prisma.pipeline.deleteMany({ where: { id: { in: pipelineIds } } }),
    prisma.hostGroup.deleteMany({ where: { id: { in: groupIds } } }),
  ])
  vi.restoreAllMocks()
  await rm(audioPath, { force: true })
  await identities.dispose()
})
afterAll(async () => { await server.close(); await closeRedis(); await prisma.$disconnect() })

async function save(token: string, providerId: string, apiKey: string) {
  rpcData(await rpc(server, "toolsV2.setProviderKey", { method: "POST", token, input: { providerId, apiKey } }), savedSchema)
}
async function seedKeys() {
  await save(aliceToken, "openai", "fixture-alice-text")
  await save(bobToken, "openai", "fixture-bob-text")
  await save(aliceToken, "huggingface-inference", "fixture-alice-media")
  await save(bobToken, "huggingface-inference", "fixture-bob-media")
}
const node = (id: string, type: PipelineNode["type"], config: Record<string, unknown> = {}): PipelineNode => ({ id, type, label: id, config, position: { x: 0, y: 0 } })
function graph(...nodes: PipelineNode[]): PipelineGraph {
  return { nodes, edges: nodes.slice(1).map((entry, index) => ({ id: `edge-${index}`, source: nodes[index]!.id, target: entry.id })) }
}
const summary = () => node("summary", "summarizer", { model: "fixture-custom", provider: "openai", text: "fixture text" })
const image = () => node("image", "imageGenerator", { prompt: "fixture image", provider: "huggingface-inference" })
async function createPipeline(owner: string, workflow: PipelineGraph, groupId?: string) {
  const data: unknown = JSON.parse(JSON.stringify(workflow))
  const pipeline = await prisma.pipeline.create({ data: { userId: owner, name: "Owned credential fixture", graph: data as Prisma.InputJsonValue, tags: [], groupId } })
  pipelineIds.push(pipeline.id)
  return pipeline
}
async function waitForRun(runId: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    const run = await prisma.pipelineRun.findUniqueOrThrow({ where: { id: runId }, include: { logs: true } })
    if (run.status !== "RUNNING" && run.status !== "PENDING" && !getActiveRunController(runId)) return run
    if (Date.now() >= deadline) throw new Error("Owned pipeline did not reach a terminal or approval state")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
async function trigger(token: string, id: string, body: Record<string, unknown> = {}) {
  return rpcData(await rpc(server, "pipeline.trigger", { method: "POST", token, input: { id, ...body } }), runSchema)
}
function assertOwnerHeaders(owner: "alice" | "bob", rotated = false) {
  const suffix = rotated ? "-rotated" : ""
  expect(requests).toEqual([
    { url: "https://api.openai.com/v1/chat/completions", authorization: `Bearer fixture-${owner}-text${suffix}` },
    { url: "https://api-inference.huggingface.co/models/black-forest-labs/FLUX.1-dev", authorization: `Bearer fixture-${owner}-media${suffix}` },
  ])
}

describe("pipeline, cron and MCP credential dispatch with encrypted owner rows", () => {
  it("uses only the authenticated single-node owner and refreshes both text/media after rotation", async () => {
    await seedKeys()
    const pipeline = await createPipeline(identities.alice.id, graph(node("start", "manualTrigger"), summary(), image()))
    for (const nodeId of ["summary", "image"]) {
      const result = rpcData(await rpc(server, "pipeline.executeNode", { method: "POST", token: aliceToken, input: { pipelineId: pipeline.id, nodeId } }), nodeSchema)
      expect(result.error).toBeUndefined()
    }
    assertOwnerHeaders("alice")
    expect((await rpc(server, "pipeline.executeNode", { method: "POST", token: bobToken, input: { pipelineId: pipeline.id, nodeId: "summary" } })).statusCode).toBe(404)
    await save(aliceToken, "openai", "fixture-alice-text-rotated")
    await save(aliceToken, "huggingface-inference", "fixture-alice-media-rotated")
    requests.length = 0
    for (const nodeId of ["summary", "image"]) expect(rpcData(await rpc(server, "pipeline.executeNode", { method: "POST", token: aliceToken, input: { pipelineId: pipeline.id, nodeId } }), nodeSchema).error).toBeUndefined()
    assertOwnerHeaders("alice", true)
  })
  it("executes manual background text/media as each pipeline's authorized initiating owner", async () => {
    await seedKeys()
    for (const [owner, token] of [[identities.alice.id, aliceToken], [identities.bob.id, bobToken]] as const) {
      requests.length = 0
      const pipeline = await createPipeline(owner, graph(node("start", "manualTrigger"), summary(), image()))
      const spoofedOwner = owner === identities.alice.id ? identities.bob.id : identities.alice.id
      const started = await trigger(token, pipeline.id, { input: { userId: spoofedOwner, _userId: spoofedOwner } })
      const run = await waitForRun(started.runId)
      expect(run.status).toBe("SUCCESS")
      assertOwnerHeaders(owner === identities.alice.id ? "alice" : "bob")
      expect(JSON.stringify([run.output, run.logs])).not.toMatch(/fixture-(alice|bob)-(text|media)/)
    }
  })
  it("uses the initiating actor's keys for a shared child, never its different owner", async () => {
    await seedKeys()
    const group = await prisma.hostGroup.create({ data: { orgId: identities.orgA.id, name: "Owned shared fixture", slug: identities.fixtureId } })
    groupIds.push(group.id)
    await prisma.hostGroupMember.createMany({ data: [{ groupId: group.id, userId: identities.alice.id }, { groupId: group.id, userId: identities.bob.id }] })
    const child = await createPipeline(identities.bob.id, graph(node("start", "manualTrigger"), summary(), image()), group.id)
    const parent = await createPipeline(identities.alice.id, graph(node("start", "manualTrigger"), node("child", "subPipeline", { pipelineId: child.id })))
    const started = await trigger(aliceToken, parent.id)
    expect((await waitForRun(started.runId)).status).toBe("SUCCESS")
    const childRuns = await prisma.pipelineRun.findMany({ where: { pipelineId: child.id } })
    expect(childRuns).toHaveLength(1)
    expect(childRuns[0]?.status).toBe("SUCCESS")
    assertOwnerHeaders("alice")
  })
  it.each(["rotate", "remove"] as const)("resolves committed keys after a real approval pause: %s", async (operation) => {
    await seedKeys()
    const pipeline = await createPipeline(identities.alice.id, graph(node("start", "manualTrigger"), node("approval", "humanApproval"), summary(), image()))
    const started = await trigger(aliceToken, pipeline.id)
    expect((await waitForRun(started.runId)).status).toBe("AWAITING_APPROVAL")
    expect(requests).toHaveLength(0)
    expect((await rpc(server, "pipeline.resume", { method: "POST", token: bobToken, input: { runId: started.runId, decisions: [{ nodeId: "approval", approved: true }] } })).statusCode).toBe(404)
    if (operation === "rotate") {
      await save(aliceToken, "openai", "fixture-alice-text-rotated")
      await save(aliceToken, "huggingface-inference", "fixture-alice-media-rotated")
    } else rpcData(await rpc(server, "toolsV2.removeProviderKey", { method: "POST", token: aliceToken, input: { providerId: "openai" } }), savedSchema)
    const result = rpcData(await rpc(server, "pipeline.resume", { method: "POST", token: aliceToken, input: { runId: started.runId, decisions: [{ nodeId: "approval", approved: true }] } }), runSchema)
    const run = await waitForRun(started.runId)
    expect(result.runId).toBe(started.runId)
    expect(run.status).toBe(operation === "rotate" ? "SUCCESS" : "FAILED")
    if (operation === "rotate") assertOwnerHeaders("alice", true)
    else { expect(requests).toHaveLength(0); expect(JSON.stringify(run.output)).toContain("Add a personal API key") }
  })
  it("uses owner-bound callbacks for every concurrent batch member", async () => {
    await seedKeys()
    const pipeline = await createPipeline(identities.alice.id, graph(node("start", "manualTrigger"), summary(), image()))
    const results = rpcData(await rpc(server, "pipeline.batchTrigger", { method: "POST", token: aliceToken, input: { id: pipeline.id, inputs: [{ index: 0 }, { index: 1 }] } }), z.object({ runs: z.array(runSchema) })).runs
    expect(results).toHaveLength(2)
    for (const result of results) expect((await waitForRun(result.runId)).status).toBe("SUCCESS")
    expect(requests.map((request) => request.authorization).sort()).toEqual(["Bearer fixture-alice-text", "Bearer fixture-alice-text", "Bearer fixture-alice-media", "Bearer fixture-alice-media"].sort())
  })
  it("reloads the live cron owner and keys after scheduling, then denies disabled/deleted jobs", async () => {
    await seedKeys()
    const pipeline = await createPipeline(identities.alice.id, graph(node("start", "cronTrigger"), summary(), image()))
    const job = await prisma.cronJob.create({ data: { userId: identities.alice.id, pipelineId: pipeline.id, name: "Owned scheduled fixture", expression: "*/5 * * * *" } })
    jobIds.push(job.id)
    const credentialRead = vi.spyOn(prisma.providerCredential, "findUnique")
    getCronScheduler().reschedule(job.id, job.expression, pipeline.id)
    expect(credentialRead).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
    await save(aliceToken, "openai", "fixture-alice-text-rotated")
    await save(aliceToken, "huggingface-inference", "fixture-alice-media-rotated")
    await scheduled.callbacks[0]!()
    assertOwnerHeaders("alice", true)
    await prisma.pipeline.update({ where: { id: pipeline.id }, data: { userId: identities.bob.id } })
    await prisma.cronJob.update({ where: { id: job.id }, data: { userId: identities.bob.id } })
    requests.length = 0
    await scheduled.callbacks[0]!()
    assertOwnerHeaders("bob")
    const completed = await prisma.pipelineRun.findMany({ where: { pipelineId: pipeline.id } })
    expect(completed).toHaveLength(2)
    expect(completed.every((run) => run.status === "SUCCESS")).toBe(true)
    await prisma.cronJob.update({ where: { id: job.id }, data: { isActive: false } })
    requests.length = 0
    await scheduled.callbacks[0]!()
    await prisma.cronJob.delete({ where: { id: job.id } })
    await scheduled.callbacks[0]!()
    expect(requests).toHaveLength(0)
    expect(await prisma.pipelineRun.count({ where: { pipelineId: pipeline.id } })).toBe(2)
  })
  it("terminally marks cron credential failures instead of leaving a RUNNING record", async () => {
    const pipeline = await createPipeline(identities.alice.id, graph(node("start", "cronTrigger"), summary()))
    const job = await prisma.cronJob.create({ data: { userId: identities.alice.id, pipelineId: pipeline.id, name: "Owned failing fixture", expression: "*/5 * * * *" } })
    jobIds.push(job.id)
    getCronScheduler().reschedule(job.id, job.expression, pipeline.id)
    await scheduled.callbacks[0]!()
    const runs = await prisma.pipelineRun.findMany({ where: { pipelineId: pipeline.id } })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: "FAILED", completedAt: expect.any(Date) })
    expect(JSON.stringify(runs[0]?.output)).toContain("Add a personal API key")
    expect(requests).toHaveLength(0)
  })
  it("binds both MCP media tools to the protected actor and observes HF rotation/removal", async () => {
    await seedKeys()
    const execute = (token: string, toolName: string, args: Record<string, unknown>) => rpc(server, "mcp.execute", { method: "POST", token, input: { toolName, args } })
    const schema = z.object({ success: z.boolean(), data: z.unknown().optional(), error: z.string().optional() })
    for (const [token, owner] of [[aliceToken, "alice"], [bobToken, "bob"]] as const) {
      requests.length = 0
      expect(rpcData(await execute(token, "flowmind.image.generate", { prompt: "fixture" }), schema)).toMatchObject({ success: true, data: { url: "data:image/png;base64,AQID" } })
      expect(rpcData(await execute(token, "flowmind.audio.transcribe", { filePath: audioPath }), schema)).toMatchObject({ success: true, data: { text: "fixture transcript" } })
      expect(requests.map((request) => request.authorization)).toEqual([`Bearer fixture-${owner}-media`, `Bearer fixture-${owner}-media`])
    }
    await save(aliceToken, "huggingface-inference", "fixture-alice-media-rotated")
    requests.length = 0
    expect(rpcData(await execute(aliceToken, "flowmind.audio.transcribe", { filePath: audioPath }), schema).success).toBe(true)
    expect(requests[0]?.authorization).toBe("Bearer fixture-alice-media-rotated")
    rpcData(await rpc(server, "toolsV2.removeProviderKey", { method: "POST", token: aliceToken, input: { providerId: "huggingface-inference" } }), savedSchema)
    requests.length = 0
    for (const [toolName, args] of [["flowmind.image.generate", { prompt: "fixture" }], ["flowmind.audio.transcribe", { filePath: audioPath }]] as const) {
      expect(rpcData(await execute(aliceToken, toolName, args), schema)).toMatchObject({ success: false, error: "Add a personal API key for the selected provider" })
    }
    expect(requests).toHaveLength(0)
  })
  it("fails corrupt remote HF credentials closed even with an explicitly enabled operator fallback", async () => {
    await prisma.providerCredential.create({ data: { userId: identities.alice.id, provider: "huggingface-inference", encryptedValue: "corrupt-owned-ciphertext" } })
    const resolver = new ProviderCredentialService(prisma.providerCredential, () => ({ allowOperatorFallback: true, operatorKeys: { "huggingface-inference": "fixture-operator-only" } }))
    const media = buildMediaProvider(identities.alice.id, resolver)
    await expect(media.generateImage("fixture")).rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    await expect(media.transcribeAudio(new Uint8Array([1]))).rejects.toMatchObject({ code: "UNREADABLE_CREDENTIAL" })
    expect(requests).toHaveLength(0)
    expect(await buildMediaProvider(identities.bob.id, resolver).transcribeAudio(new Uint8Array([1]))).toBe("fixture transcript")
    expect(requests[0]?.authorization).toBe("Bearer fixture-operator-only")
  })
  it("does not decrypt or infer for simulation and options-only operations", async () => {
    const read = vi.spyOn(prisma.providerCredential, "findUnique")
    const workflow = graph(node("start", "manualTrigger"), summary(), image())
    expect((await rpc(server, "pipeline.simulate", { token: aliceToken, input: { graph: workflow } })).statusCode).toBe(200)
    expect((await rpc(server, "pipeline.loadOptions", { token: aliceToken, input: { nodeType: "summarizer", field: "model" } })).statusCode).toBe(200)
    expect(read).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
  })
})
