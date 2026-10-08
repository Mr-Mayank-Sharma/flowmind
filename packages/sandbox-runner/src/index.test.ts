import { describe, expect, it } from "vitest"
import { parseRelativePath } from "@flowmind/workspace"
import { assertContainerProfile, ownerLabel } from "./docker"
import { buildDockerCreateArgs, createConfiguredSandboxRunner, DockerSandboxRunner, parseWorkerResponse, type DockerExecutor } from "."

const IMAGE_ID = `sha256:${"a".repeat(64)}`
const CONTAINER_ID = "b".repeat(64)
const NAME = `flowmind-sandbox-${"c".repeat(32)}`

function response(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, ok: true, exitCode: 0, stdout: "hello", stderr: "", files: [], deletedFiles: [], ...overrides })
}

function profile(name: string): Record<string, unknown> {
  return {
    Id: CONTAINER_ID, Image: IMAGE_ID, State: { Status: "created" }, AppArmorProfile: "docker-default", Mounts: [],
    Config: { Image: IMAGE_ID, User: "65532:65532", OpenStdin: true, Tty: false,
      Entrypoint: ["/usr/local/bin/python3"], Cmd: ["-I", "/opt/flowmind/worker.py"],
      Labels: { "com.flowmind.sandbox": "true", "com.flowmind.owner": ownerLabel("owner-a"), "com.flowmind.run": name } },
    HostConfig: { Privileged: false, ReadonlyRootfs: true, Init: true, NetworkMode: "none", IpcMode: "private", PidMode: "", CgroupnsMode: "private",
      Memory: 512 * 1024 * 1024, MemorySwap: 512 * 1024 * 1024, NanoCpus: 1_000_000_000, PidsLimit: 64, CapDrop: ["ALL"],
      Ulimits: [{ Name: "nofile", Soft: 128, Hard: 128 }, { Name: "fsize", Soft: 16_777_216, Hard: 16_777_216 }],
      SecurityOpt: ["no-new-privileges=true", "apparmor=docker-default"], LogConfig: { Type: "none" },
      Tmpfs: { "/workspace": "rw,noexec,nosuid,nodev,size=128m,nr_inodes=2048,uid=65532,gid=65532,mode=0700",
        "/tmp": "rw,noexec,nosuid,nodev,size=32m,nr_inodes=512,uid=65532,gid=65532,mode=0700" } },
  }
}

function executor(options: { response?: string; createFailure?: boolean; startFailure?: boolean; startError?: string; cleanupFailure?: boolean } = {}): {
  execute: DockerExecutor; calls: Array<{ args: readonly string[]; input: string }>
} {
  const calls: Array<{ args: readonly string[]; input: string }> = []
  let name = NAME
  const execute: DockerExecutor = async (args, input) => {
    calls.push({ args, input })
    const success = { exitCode: 0, stdout: "", stderr: "" }
    if (args[0] === "image") return { ...success, stdout: IMAGE_ID + "\n" }
    if (args[0] === "create") {
      name = args.find((arg) => arg.startsWith("--name="))!.slice(7)
      return { ...success, exitCode: options.createFailure ? 1 : 0, stdout: CONTAINER_ID + "\n" }
    }
    if (args[0] === "inspect") return { ...success, stdout: JSON.stringify(profile(name)) }
    if (args[0] === "start") {
      if (options.startFailure) throw new Error("raw Docker secret")
      return { ...success, exitCode: options.startError === undefined ? 0 : 255, stdout: options.response ?? response(), stderr: options.startError ?? "" }
    }
    return { ...success, exitCode: options.cleanupFailure ? 1 : 0 }
  }
  return { execute, calls }
}

describe("sandbox runner", () => {
  it("constructs fixed hardening with no host mount, secret environment, mutable image or shell", () => {
    const args = buildDockerCreateArgs(IMAGE_ID, "owner-a", NAME)
    expect(args).toEqual(expect.arrayContaining([
      "--interactive", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges=true", "--security-opt=apparmor=docker-default",
      "--user=65532:65532", "--memory=512m", "--memory-swap=512m", "--cpus=1", "--pids-limit=64", "--log-driver=none",
    ]))
    expect(args).not.toEqual(expect.arrayContaining(["--ipc=private", "--pid=private"]))
    expect(args.some((arg) => /^--(?:env|volume|mount|privileged)/u.test(arg))).toBe(false)
    expect(args.slice(-3)).toEqual([IMAGE_ID, "-I", "/opt/flowmind/worker.py"])
    expect(() => buildDockerCreateArgs("python:3.12", "owner-a", NAME)).toThrowError(expect.objectContaining({ code: "CONFIGURATION_UNAVAILABLE" }))
    expect(() => createConfiguredSandboxRunner({})).toThrowError(expect.objectContaining({ code: "CONFIGURATION_UNAVAILABLE" }))
  })

  it("inspects the actual profile before starting and cleans the exact owned ID", async () => {
    const { execute, calls } = executor()
    const result = await new DockerSandboxRunner({ imageId: IMAGE_ID, execute }).run({ ownerId: "owner-a", runtime: "python", source: "print('hello')" })
    expect(result).toMatchObject({ ok: true, exitCode: 0, stdout: "hello" })
    expect(calls.map((call) => call.args[0])).toEqual(["image", "create", "inspect", "start", "rm"])
    expect(calls[4]?.args).toEqual(["rm", "--force", "--volumes", CONTAINER_ID])
    expect(JSON.parse(calls[3]!.input)).toMatchObject({ version: 1, runtime: "python", source: "print('hello')", timeoutMs: 30_000 })
    expect(calls[3]?.input).not.toContain("owner-a")
  })

  it.each(["Privileged", "ReadonlyRootfs", "NetworkMode", "PidsLimit", "Ulimits", "SecurityOpt", "Binds", "Devices", "Tmpfs"])("denies a changed %s profile before start", (field) => {
    const actual = profile(NAME)
    const host = actual.HostConfig as Record<string, unknown>
    host[field] = "unsafe"
    expect(() => assertContainerProfile(JSON.stringify(actual), IMAGE_ID, "owner-a", NAME)).toThrowError(expect.objectContaining({ code: "PROFILE_NOT_VERIFIED" }))
  })

  it("validates requests before any Docker calls", async () => {
    const { execute, calls } = executor()
    const runner = new DockerSandboxRunner({ imageId: IMAGE_ID, execute })
    const request = { ownerId: "owner-a", runtime: "python" as const, source: "" }
    for (const invalid of [{ ...request, timeoutMs: 60_001 }, { ...request, ownerId: "../b" }, { ...request, source: "x".repeat(768 * 1024 + 1) }]) {
      await expect(runner.run(invalid)).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    }
    const file = { path: parseRelativePath("a.txt"), contents: Buffer.from("a") }
    await expect(runner.run({ ...request, files: [file, file] })).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    expect(calls).toHaveLength(0)
  })

  it("cleans up after malformed output and rejected start", async () => {
    for (const options of [{ response: "not-json" }, { startFailure: true }]) {
      const { execute, calls } = executor(options)
      await expect(new DockerSandboxRunner({ imageId: IMAGE_ID, execute }).run({ ownerId: "owner-a", runtime: "python", source: "" })).rejects.toBeInstanceOf(Error)
      expect(calls.at(-1)?.args).toEqual(["rm", "--force", "--volumes", CONTAINER_ID])
    }
  })

  it("reports a required runtime profile failure as unavailable", async () => {
    const { execute, calls } = executor({ startError: "exec /usr/local/bin/python3: operation not permitted\n" })
    await expect(new DockerSandboxRunner({ imageId: IMAGE_ID, execute }).run({ ownerId: "owner-a", runtime: "python", source: "" }))
      .rejects.toMatchObject({ code: "CONFIGURATION_UNAVAILABLE", message: "Sandbox Docker runtime rejected the required containment profile" })
    expect(calls.at(-1)?.args).toEqual(["rm", "--force", "--volumes", CONTAINER_ID])
  })

  it("does not report success when cleanup fails", async () => {
    const { execute } = executor({ cleanupFailure: true })
    await expect(new DockerSandboxRunner({ imageId: IMAGE_ID, execute }).run({ ownerId: "owner-a", runtime: "python", source: "" })).rejects.toMatchObject({ code: "CLEANUP_FAILED" })
  })

  it.each([
    { ok: true, exitCode: 1 },
    { files: [{ path: "../foreign", contentsBase64: "YQ==" }] },
    { files: [{ path: "file", contentsBase64: "YQ" }] },
    { files: [{ path: "file", contentsBase64: "YQ==" }], deletedFiles: ["file"] },
    { ok: false, exitCode: 1, deletedFiles: ["file"] },
    { files: [{ path: ".flowmind-program.py", contentsBase64: "" }] },
  ])("rejects untrusted inconsistent, traversal, alias or failed writeback results %j", (invalid) => {
    expect(() => parseWorkerResponse(response(invalid))).toThrowError(expect.objectContaining({ code: "PROTOCOL_ERROR" }))
  })
})
