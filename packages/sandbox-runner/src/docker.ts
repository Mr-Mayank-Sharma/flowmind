import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { TextDecoder } from "node:util"
import { assertOwnerId, isRecord, parseJson, SANDBOX_LIMITS, SandboxError } from "./protocol"

export interface DockerExecutionResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

export interface DockerExecutionOptions {
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export type DockerExecutor = (
  args: readonly string[], input: string, options: DockerExecutionOptions,
) => Promise<DockerExecutionResult>

const LABEL = "com.flowmind.sandbox"
const ENTRYPOINT = "/usr/local/bin/python3"
const COMMAND = ["-I", "/opt/flowmind/worker.py"]
const TMPFS = {
  "/workspace": "rw,noexec,nosuid,nodev,size=128m,nr_inodes=2048,uid=65532,gid=65532,mode=0700",
  "/tmp": "rw,noexec,nosuid,nodev,size=32m,nr_inodes=512,uid=65532,gid=65532,mode=0700",
}
const ULIMITS = [
  { Name: "nofile", Soft: 128, Hard: 128 },
  { Name: "fsize", Soft: 16_777_216, Hard: 16_777_216 },
] as const

export function assertImageId(imageId: unknown): asserts imageId is string {
  if (typeof imageId !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(imageId)) {
    throw new SandboxError("CONFIGURATION_UNAVAILABLE", "Sandbox image must be an immutable local image ID")
  }
}

export function ownerLabel(ownerId: string): string {
  assertOwnerId(ownerId)
  return createHash("sha256").update(ownerId, "utf8").digest("hex").slice(0, 32)
}

export function buildDockerCreateArgs(imageId: string, ownerId: string, name: string): readonly string[] {
  assertImageId(imageId)
  assertOwnerId(ownerId)
  if (!/^flowmind-sandbox-[a-f0-9]{32}$/u.test(name)) throw new SandboxError("INVALID_REQUEST", "Sandbox name is invalid")
  return [
    "create", "--interactive", "--init", `--name=${name}`, "--pull=never",
    "--network=none", "--cgroupns=private", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges=true", "--security-opt=apparmor=docker-default", "--user=65532:65532",
    "--memory=512m", "--memory-swap=512m", "--cpus=1", "--pids-limit=64",
    "--ulimit=nofile=128:128", "--ulimit=fsize=16777216:16777216", "--stop-timeout=1", "--no-healthcheck",
    "--log-driver=none", `--tmpfs=/workspace:${TMPFS["/workspace"]}`, `--tmpfs=/tmp:${TMPFS["/tmp"]}`,
    `--label=${LABEL}=true`, `--label=com.flowmind.owner=${ownerLabel(ownerId)}`, `--label=com.flowmind.run=${name}`,
    `--entrypoint=${ENTRYPOINT}`, imageId, ...COMMAND,
  ]
}

export function assertContainerProfile(raw: string, imageId: string, ownerId: string, name: string): string {
  const container = parseJson(raw)
  const profileError = (): never => { throw new SandboxError("PROFILE_NOT_VERIFIED", "Sandbox container profile failed inspection") }
  if (!isRecord(container) || typeof container.Id !== "string" || !/^[a-f0-9]{64}$/u.test(container.Id)) return profileError()
  const config = container.Config
  const host = container.HostConfig
  if (!isRecord(config) || !isRecord(host) || !isRecord(config.Labels) || !isRecord(host.Tmpfs) ||
    !isRecord(host.LogConfig) || !isRecord(container.State)) return profileError()
  const isEmpty = (value: unknown): boolean => value === null || value === undefined ||
    (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0)
  const matches = (value: unknown, expected: unknown): boolean => JSON.stringify(value) === JSON.stringify(expected)
  const matchesUlimits = (value: unknown): boolean => {
    if (!Array.isArray(value) || value.length !== ULIMITS.length) return false
    return ULIMITS.every((expected) => value.some((actual) => isRecord(actual) &&
      actual.Name === expected.Name && actual.Soft === expected.Soft && actual.Hard === expected.Hard))
  }
  const matchesTmpfsMounts = (value: unknown): boolean => {
    if (value === null || value === undefined) return true
    if (!Array.isArray(value) || value.length === 0) return Array.isArray(value)
    if (value.length !== Object.keys(TMPFS).length) return false
    return Object.keys(TMPFS).every((destination) => value.some((mount) => isRecord(mount) &&
      mount.Type === "tmpfs" && mount.Destination === destination && mount.RW === true &&
      (mount.Source === undefined || mount.Source === "")))
  }
  if (container.Image !== imageId || container.State.Status !== "created" || config.Image !== imageId ||
    config.User !== "65532:65532" || config.OpenStdin !== true || config.Tty !== false ||
    !matches(config.Entrypoint, [ENTRYPOINT]) || !matches(config.Cmd, COMMAND) ||
    config.Labels[LABEL] !== "true" || config.Labels["com.flowmind.owner"] !== ownerLabel(ownerId) ||
    config.Labels["com.flowmind.run"] !== name ||
    host.Privileged !== false || host.ReadonlyRootfs !== true || host.Init !== true ||
    host.NetworkMode !== "none" || host.IpcMode !== "private" || host.PidMode !== "" || host.CgroupnsMode !== "private" ||
    host.Memory !== 512 * 1024 * 1024 || host.MemorySwap !== 512 * 1024 * 1024 || host.NanoCpus !== 1_000_000_000 ||
    host.PidsLimit !== 64 || !matchesUlimits(host.Ulimits) || !matches(host.CapDrop, ["ALL"]) ||
    !matches(host.SecurityOpt, ["no-new-privileges=true", "apparmor=docker-default"]) ||
    host.LogConfig.Type !== "none" || container.AppArmorProfile !== "docker-default" ||
    !isEmpty(host.Binds) || !matchesTmpfsMounts(host.Mounts) || !matchesTmpfsMounts(container.Mounts) ||
    !isEmpty(host.CapAdd) || !isEmpty(host.Devices) || !isEmpty(host.DeviceRequests) ||
    !isEmpty(config.Volumes) || !isEmpty(config.ExposedPorts) || !isEmpty(host.PortBindings) ||
    Object.keys(host.Tmpfs).length !== 2 || host.Tmpfs["/workspace"] !== TMPFS["/workspace"] || host.Tmpfs["/tmp"] !== TMPFS["/tmp"]) {
    return profileError()
  }
  return container.Id
}

export function createDockerExecutor(binary: string, dockerHost?: string): DockerExecutor {
  if (dockerHost !== undefined && !/^unix:\/\/\/[^\u0000-\u001f]+$/u.test(dockerHost)) {
    throw new SandboxError("CONFIGURATION_UNAVAILABLE", "Sandbox daemon must be an explicitly configured local Unix socket")
  }
  return (args, input, options) => new Promise<DockerExecutionResult>((resolve, reject) => {
    if (options.signal?.aborted) { reject(new SandboxError("CANCELLED", "Sandbox execution was cancelled")); return }
    const env: NodeJS.ProcessEnv = { PATH: "/usr/local/bin:/usr/bin:/bin:/snap/bin" }
    if (dockerHost !== undefined) env.DOCKER_HOST = dockerHost
    const child = spawn(binary, [...args], { env, stdio: ["pipe", "pipe", "pipe"] })
    const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] }
    const sizes = { stdout: 0, stderr: 0 }
    let failure: SandboxError | undefined
    const stop = (error: SandboxError): void => { failure ??= error; child.kill("SIGKILL") }
    const cancel = (): void => stop(new SandboxError("CANCELLED", "Sandbox execution was cancelled"))
    options.signal?.addEventListener("abort", cancel, { once: true })
    const deadline = setTimeout(() => stop(new SandboxError("TIMEOUT", "Sandbox execution timed out")), options.timeoutMs)
    const clean = (): void => { clearTimeout(deadline); options.signal?.removeEventListener("abort", cancel) }
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        if (failure) return
        sizes[stream] += chunk.length
        if (sizes[stream] > SANDBOX_LIMITS.maxMessageBytes) { stop(new SandboxError("OUTPUT_LIMIT", "Sandbox process output exceeds its limit")); return }
        chunks[stream].push(chunk)
      })
    }
    child.stdin.on("error", () => stop(new SandboxError("RUN_FAILED", "Sandbox input transport failed")))
    child.once("error", () => { clean(); reject(new SandboxError("CONFIGURATION_UNAVAILABLE", "Sandbox Docker transport is unavailable")) })
    child.once("close", (exitCode) => {
      clean()
      if (failure) { reject(failure); return }
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true })
        resolve({ exitCode, stdout: decoder.decode(Buffer.concat(chunks.stdout)), stderr: decoder.decode(Buffer.concat(chunks.stderr)) })
      } catch { reject(new SandboxError("PROTOCOL_ERROR", "Sandbox transport returned invalid UTF-8")) }
    })
    child.stdin.end(input)
  })
}
