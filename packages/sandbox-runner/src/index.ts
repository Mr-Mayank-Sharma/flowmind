import { randomUUID } from "node:crypto"
import { assertContainerProfile, assertImageId, buildDockerCreateArgs, createDockerExecutor, type DockerExecutor } from "./docker"
import { encodeRequest, parseWorkerResponse, SANDBOX_LIMITS, SandboxError, type SandboxRunRequest, type SandboxRunResult } from "./protocol"

export * from "./protocol"
export * from "./writeback"
export { buildDockerCreateArgs, type DockerExecutor, type DockerExecutionResult } from "./docker"

export interface SandboxRunnerOptions {
  readonly imageId: string
  readonly dockerHost?: string
  readonly execute?: DockerExecutor
}

export class DockerSandboxRunner {
  private readonly execute: DockerExecutor

  constructor(private readonly options: SandboxRunnerOptions) {
    assertImageId(options.imageId)
    this.execute = options.execute ?? createDockerExecutor("docker", options.dockerHost)
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const input = encodeRequest(request)
    if (request.signal?.aborted) throw new SandboxError("CANCELLED", "Sandbox execution was cancelled")
    const control = { timeoutMs: 5_000, signal: request.signal }
    const image = await this.execute(["image", "inspect", "--format={{.Id}}", this.options.imageId], "", control)
    if (image.exitCode !== 0 || image.stdout.trim() !== this.options.imageId) {
      throw new SandboxError("IMAGE_NOT_VERIFIED", "Configured sandbox image is not available locally")
    }
    const name = `flowmind-sandbox-${randomUUID().replaceAll("-", "")}`
    let containerId: string | undefined
    try {
      const created = await this.execute(buildDockerCreateArgs(this.options.imageId, request.ownerId, name), "", control)
      if (created.exitCode !== 0 || !/^[a-f0-9]{64}$/u.test(created.stdout.trim())) {
        throw new SandboxError("RUN_FAILED", "Sandbox container creation failed")
      }
      containerId = created.stdout.trim()
      const inspection = await this.execute(["inspect", "--format={{json .}}", containerId], "", control)
      if (inspection.exitCode !== 0 || assertContainerProfile(inspection.stdout, this.options.imageId, request.ownerId, name) !== containerId) {
        throw new SandboxError("PROFILE_NOT_VERIFIED", "Sandbox profile inspection failed")
      }
      const result = await this.execute(["start", "--attach", "--interactive", containerId], input, {
        timeoutMs: (request.timeoutMs ?? SANDBOX_LIMITS.timeoutMs) + 2_000, signal: request.signal,
      })
      if (result.exitCode !== 0) throw createStartFailure(result.stderr)
      return parseWorkerResponse(result.stdout)
    } finally {
      if (containerId !== undefined) {
        let cleanup
        try {
          cleanup = await this.execute(["rm", "--force", "--volumes", containerId], "", { timeoutMs: 5_000 })
        } catch {
          throw new SandboxError("CLEANUP_FAILED", "Owned sandbox container cleanup failed")
        }
        if (cleanup.exitCode !== 0) throw new SandboxError("CLEANUP_FAILED", "Owned sandbox container cleanup failed")
      }
    }
  }
}

function createStartFailure(stderr: string): SandboxError {
  if (/(?:^|\n)exec [^\r\n]+: operation not permitted(?:\r?\n|$)/iu.test(stderr)) {
    return new SandboxError("CONFIGURATION_UNAVAILABLE", "Sandbox Docker runtime rejected the required containment profile")
  }
  return new SandboxError("RUN_FAILED", "Sandbox worker terminated without a valid result")
}

export function createConfiguredSandboxRunner(env: NodeJS.ProcessEnv = process.env): DockerSandboxRunner {
  return new DockerSandboxRunner({ imageId: env.FLOWMIND_SANDBOX_IMAGE_ID ?? "", dockerHost: env.FLOWMIND_SANDBOX_DOCKER_HOST })
}
