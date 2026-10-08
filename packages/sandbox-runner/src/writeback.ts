import { parseRelativePath, TenantWorkspace, WorkspaceError, type RelativePath } from "@flowmind/workspace"
import {
  assertOwnerId,
  encodeRequest,
  parseWorkerResponse,
  SANDBOX_LIMITS,
  SandboxError,
  type SandboxErrorCode,
  type SandboxInputFile,
  type SandboxRunRequest,
  type SandboxRunResult,
} from "./protocol"

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

export interface SandboxSourceRequest {
  readonly ownerId: string
  readonly runtime: SandboxRunRequest["runtime"]
  readonly source: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface SandboxRunner {
  run(request: SandboxRunRequest): Promise<SandboxRunResult>
}

export interface SandboxWritebackAuthorization {
  readonly ownerId: string
  readonly sessionId: string
  readonly readPaths: readonly RelativePath[]
  readonly writePaths: readonly RelativePath[]
}

export interface SandboxWritebackRunOptions {
  readonly workspace: TenantWorkspace
  readonly authorization: SandboxWritebackAuthorization
  readonly request: SandboxSourceRequest
  readonly runner: SandboxRunner
}

export interface SandboxCommittedOutcome {
  readonly status: "COMMITTED"
  readonly ownerId: string
  readonly sessionId: string
  readonly exitCode: 0
  readonly stdout: string
  readonly stderr: string
  readonly changedPaths: readonly RelativePath[]
  readonly deletedPaths: readonly RelativePath[]
}

export interface SandboxFailedOutcome {
  readonly status: "FAILED"
  readonly ownerId: string
  readonly sessionId: string
  readonly code: SandboxErrorCode
  readonly message: string
  readonly exitCode?: number
}

export type SandboxWritebackOutcome = SandboxCommittedOutcome | SandboxFailedOutcome

interface AuthorizedPaths {
  readonly readPaths: readonly RelativePath[]
  readonly writePaths: readonly RelativePath[]
}

interface StagedWorkspace {
  readonly files: readonly SandboxInputFile[]
  readonly originals: ReadonlyMap<RelativePath, Uint8Array>
}

interface PlannedChange {
  readonly path: RelativePath
  readonly previous: Uint8Array | undefined
  readonly next: Uint8Array | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function parseAuthorizedPath(value: unknown, scope: string): RelativePath {
  try {
    const relativePath = parseRelativePath(value)
    if (relativePath.split("/").some((component) => component.startsWith(".flowmind-"))) throw new Error("reserved")
    return relativePath
  } catch {
    throw new SandboxError("AUTHORIZATION_FAILED", `${scope} contains an invalid workspace reference`)
  }
}

function parseAuthorizedPaths(value: unknown, scope: string): readonly RelativePath[] {
  if (!Array.isArray(value) || value.length > SANDBOX_LIMITS.maxFiles) {
    throw new SandboxError("AUTHORIZATION_FAILED", `${scope} exceeds its file-count limit`)
  }
  const seen = new Set<string>()
  return value.map((rawPath) => {
    const relativePath = parseAuthorizedPath(rawPath, scope)
    if (seen.has(relativePath)) throw new SandboxError("AUTHORIZATION_FAILED", `${scope} contains a duplicate reference`)
    seen.add(relativePath)
    return relativePath
  })
}

function validateAuthorization(workspace: TenantWorkspace, authorization: SandboxWritebackAuthorization): AuthorizedPaths {
  if (!isRecord(authorization)) throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox authorization is missing")
  try {
    assertOwnerId(authorization.ownerId)
  } catch {
    throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox authorization owner is invalid")
  }
  if (workspace.ownerId !== authorization.ownerId) {
    throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox authorization does not match the workspace owner")
  }
  if (typeof authorization.sessionId !== "string" || !SESSION_ID_PATTERN.test(authorization.sessionId)) {
    throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox session authorization is invalid")
  }
  return {
    readPaths: parseAuthorizedPaths(authorization.readPaths, "Sandbox read scope"),
    writePaths: parseAuthorizedPaths(authorization.writePaths, "Sandbox write scope"),
  }
}

function validateRequest(request: SandboxSourceRequest, ownerId: string): void {
  if (!isRecord(request) || request.ownerId !== ownerId) {
    throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox request does not match the authorized owner")
  }
  encodeRequest({ ownerId, runtime: request.runtime, source: request.source, timeoutMs: request.timeoutMs, files: [] })
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new SandboxError("CANCELLED", "Sandbox execution was cancelled")
}

async function stageWorkspace(workspace: TenantWorkspace, paths: readonly RelativePath[], signal: AbortSignal | undefined): Promise<StagedWorkspace> {
  const files: SandboxInputFile[] = []
  const originals = new Map<RelativePath, Uint8Array>()
  let totalBytes = 0
  for (const path of paths) {
    assertNotAborted(signal)
    const contents = Uint8Array.from(await workspace.readFile(path))
    totalBytes += contents.byteLength
    if (totalBytes > SANDBOX_LIMITS.maxStagedBytes) {
      throw new SandboxError("BUDGET_EXCEEDED", "Sandbox staged file bytes exceed their limit")
    }
    originals.set(path, contents)
    files.push({ path, contents: Uint8Array.from(contents) })
  }
  return { files, originals }
}

function normalizeRunnerResult(result: unknown): SandboxRunResult {
  if (!isRecord(result) || !Array.isArray(result.files) || !Array.isArray(result.deletedFiles)) {
    throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned an invalid execution result")
  }
  const files = result.files.map((rawFile: unknown) => {
    if (!isRecord(rawFile) || !(rawFile.contents instanceof Uint8Array)) {
      throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned an invalid file result")
    }
    return { path: rawFile.path, contentsBase64: Buffer.from(rawFile.contents).toString("base64") }
  })
  return parseWorkerResponse(JSON.stringify({
    version: 1,
    ok: result.ok,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    files,
    deletedFiles: result.deletedFiles,
  }))
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

async function readOptional(workspace: TenantWorkspace, path: RelativePath): Promise<Uint8Array | undefined> {
  try {
    return Uint8Array.from(await workspace.readFile(path))
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "NOT_FOUND") return undefined
    throw new SandboxError("WRITEBACK_CONFLICT", "Workspace changed in an incompatible way before writeback")
  }
}

function assertWriteScope(path: RelativePath, writePaths: ReadonlySet<string>): void {
  if (!writePaths.has(path)) throw new SandboxError("AUTHORIZATION_FAILED", "Sandbox returned a path outside the write scope")
}

async function planWriteback(
  workspace: TenantWorkspace,
  result: SandboxRunResult,
  staged: StagedWorkspace,
  writePaths: readonly RelativePath[],
  signal: AbortSignal | undefined,
): Promise<readonly PlannedChange[]> {
  const allowedWrites = new Set(writePaths)
  const plans: PlannedChange[] = []
  for (const file of result.files) {
    assertNotAborted(signal)
    assertWriteScope(file.path, allowedWrites)
    const previous = staged.originals.get(file.path)
    const current = await readOptional(workspace, file.path)
    if (previous === undefined ? current !== undefined : current === undefined || !sameBytes(current, previous)) {
      throw new SandboxError("WRITEBACK_CONFLICT", "Workspace changed in an incompatible way before writeback")
    }
    plans.push({ path: file.path, previous, next: Uint8Array.from(file.contents) })
  }
  for (const path of result.deletedFiles) {
    assertNotAborted(signal)
    assertWriteScope(path, allowedWrites)
    const previous = staged.originals.get(path)
    if (previous === undefined) throw new SandboxError("WRITEBACK_CONFLICT", "Sandbox cannot delete an unstaged workspace file")
    const current = await readOptional(workspace, path)
    if (current === undefined || !sameBytes(current, previous)) {
      throw new SandboxError("WRITEBACK_CONFLICT", "Workspace changed in an incompatible way before writeback")
    }
    plans.push({ path, previous, next: undefined })
  }
  return plans
}

async function rollback(workspace: TenantWorkspace, applied: readonly PlannedChange[]): Promise<boolean> {
  let succeeded = true
  for (const change of [...applied].reverse()) {
    try {
      if (change.previous === undefined) await workspace.deleteFile(change.path)
      else await workspace.writeFile(change.path, change.previous)
    } catch {
      succeeded = false
    }
  }
  return succeeded
}

async function commitWriteback(workspace: TenantWorkspace, plans: readonly PlannedChange[], signal: AbortSignal | undefined): Promise<void> {
  const applied: PlannedChange[] = []
  try {
    for (const change of plans) {
      assertNotAborted(signal)
      if (change.next === undefined) await workspace.deleteFile(change.path)
      else await workspace.writeFile(change.path, change.next)
      applied.push(change)
    }
  } catch (error) {
    if (!await rollback(workspace, applied)) throw new SandboxError("WRITEBACK_FAILED", "Sandbox writeback failed and could not be fully rolled back")
    if (error instanceof SandboxError) throw error
    throw new SandboxError("WRITEBACK_FAILED", "Sandbox writeback failed")
  }
}

interface OutcomeIdentity {
  readonly ownerId: string
  readonly sessionId: string
}

function outcomeIdentity(authorization: unknown): OutcomeIdentity {
  if (!isRecord(authorization)) return { ownerId: "", sessionId: "" }
  const ownerId = typeof authorization.ownerId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(authorization.ownerId)
    ? authorization.ownerId
    : ""
  const sessionId = typeof authorization.sessionId === "string" && SESSION_ID_PATTERN.test(authorization.sessionId)
    ? authorization.sessionId
    : ""
  return { ownerId, sessionId }
}

function failedOutcome(identity: OutcomeIdentity, error: unknown, exitCode?: number): SandboxFailedOutcome {
  const code = error instanceof SandboxError ? error.code : "RUN_FAILED"
  return {
    status: "FAILED",
    ownerId: identity.ownerId,
    sessionId: identity.sessionId,
    code,
    message: "Sandbox execution failed; no workspace change was committed",
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

export async function runAuthorizedSandbox(options: SandboxWritebackRunOptions): Promise<SandboxWritebackOutcome> {
  const { workspace, authorization, request, runner } = options
  const identity = outcomeIdentity(authorization)
  try {
    const paths = validateAuthorization(workspace, authorization)
    validateRequest(request, authorization.ownerId)
    assertNotAborted(request.signal)

    const staged = await stageWorkspace(workspace, paths.readPaths, request.signal)
    const sandboxRequest: SandboxRunRequest = { ...request, ownerId: authorization.ownerId, files: staged.files }
    encodeRequest(sandboxRequest)

    const rawResult = await runner.run(sandboxRequest)
    const result = normalizeRunnerResult(rawResult)
    assertNotAborted(request.signal)
    if (!result.ok) return failedOutcome(identity, new SandboxError("RUN_FAILED", "Sandbox worker failed"), result.exitCode)
    const plans = await planWriteback(workspace, result, staged, paths.writePaths, request.signal)
    await commitWriteback(workspace, plans, request.signal)
    return {
      status: "COMMITTED",
      ownerId: identity.ownerId,
      sessionId: identity.sessionId,
      exitCode: 0,
      stdout: result.stdout,
      stderr: result.stderr,
      changedPaths: result.files.map((file) => file.path),
      deletedPaths: result.deletedFiles,
    }
  } catch (error) {
    return failedOutcome(identity, error)
  }
}
