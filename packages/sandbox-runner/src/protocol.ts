import { parseRelativePath, type RelativePath } from "@flowmind/workspace"

export const SANDBOX_LIMITS = {
  maxSourceBytes: 768 * 1024,
  maxFileBytes: 512 * 1024,
  maxMessageBytes: 1024 * 1024,
  maxFiles: 128,
  maxStagedBytes: 512 * 1024,
  maxWritebackBytes: 512 * 1024,
  timeoutMs: 30_000,
  maxTimeoutMs: 60_000,
} as const

export type SandboxErrorCode =
  | "CONFIGURATION_UNAVAILABLE"
  | "INVALID_REQUEST"
  | "AUTHORIZATION_FAILED"
  | "IMAGE_NOT_VERIFIED"
  | "PROFILE_NOT_VERIFIED"
  | "OUTPUT_LIMIT"
  | "BUDGET_EXCEEDED"
  | "TIMEOUT"
  | "CANCELLED"
  | "RUN_FAILED"
  | "CLEANUP_FAILED"
  | "WRITEBACK_CONFLICT"
  | "WRITEBACK_FAILED"
  | "PROTOCOL_ERROR"

export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode, message: string) {
    super(message)
    this.name = "SandboxError"
  }
}

export interface SandboxInputFile {
  readonly path: RelativePath
  readonly contents: Uint8Array
}

export interface SandboxRunRequest {
  readonly ownerId: string
  readonly runtime: "python"
  readonly source: string
  readonly files?: readonly SandboxInputFile[]
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface SandboxRunResult {
  readonly ok: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly files: readonly SandboxInputFile[]
  readonly deletedFiles: readonly RelativePath[]
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned malformed protocol output")
  }
}

export function assertOwnerId(ownerId: unknown): asserts ownerId is string {
  if (typeof ownerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(ownerId)) {
    throw new SandboxError("INVALID_REQUEST", "Sandbox owner is invalid")
  }
}

function assertText(value: unknown, maximum: number, code: SandboxErrorCode): asserts value is string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > maximum) {
    throw new SandboxError(code, "Sandbox text exceeds its type or byte limit")
  }
}

function parseFilePath(value: unknown, code: SandboxErrorCode): RelativePath {
  try {
    const filePath = parseRelativePath(value)
    if (filePath.split("/").some((part) => part.startsWith(".flowmind-"))) throw new Error("reserved")
    return filePath
  } catch {
    throw new SandboxError(code, "Sandbox file path is invalid or reserved")
  }
}

export function encodeRequest(request: SandboxRunRequest): string {
  assertOwnerId(request.ownerId)
  if (request.runtime !== "python") throw new SandboxError("INVALID_REQUEST", "Sandbox runtime is not installed")
  assertText(request.source, SANDBOX_LIMITS.maxSourceBytes, "INVALID_REQUEST")
  const timeoutMs = request.timeoutMs ?? SANDBOX_LIMITS.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > SANDBOX_LIMITS.maxTimeoutMs) {
    throw new SandboxError("INVALID_REQUEST", "Sandbox timeout is outside its allowed range")
  }
  const files = request.files ?? []
  if (!Array.isArray(files) || files.length > SANDBOX_LIMITS.maxFiles) {
    throw new SandboxError("INVALID_REQUEST", "Sandbox input file count exceeds its limit")
  }
  const seen = new Set<string>()
  let totalFileBytes = 0
  const encodedFiles = files.map((file: SandboxInputFile) => {
    const filePath = parseFilePath(file.path, "INVALID_REQUEST")
    if (!(file.contents instanceof Uint8Array) || file.contents.byteLength > SANDBOX_LIMITS.maxFileBytes || seen.has(filePath)) {
      throw new SandboxError("INVALID_REQUEST", "Sandbox input file is duplicate or exceeds its limit")
    }
    totalFileBytes += file.contents.byteLength
    if (totalFileBytes > SANDBOX_LIMITS.maxStagedBytes) {
      throw new SandboxError("BUDGET_EXCEEDED", "Sandbox staged file bytes exceed their limit")
    }
    seen.add(filePath)
    return { path: filePath, contentsBase64: Buffer.from(file.contents).toString("base64") }
  })
  const input = JSON.stringify({ version: 1, runtime: request.runtime, source: request.source, timeoutMs, files: encodedFiles })
  assertText(input, SANDBOX_LIMITS.maxMessageBytes, "INVALID_REQUEST")
  return input
}

export function parseWorkerResponse(stdout: string): SandboxRunResult {
  assertText(stdout, SANDBOX_LIMITS.maxMessageBytes, "OUTPUT_LIMIT")
  const response = parseJson(stdout)
  if (!isRecord(response) || response.version !== 1 || typeof response.ok !== "boolean" ||
    typeof response.exitCode !== "number" || !Number.isSafeInteger(response.exitCode) ||
    response.exitCode < -127 || response.exitCode > 255 || response.ok !== (response.exitCode === 0)) {
    throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned an inconsistent process result")
  }
  assertText(response.stdout, SANDBOX_LIMITS.maxMessageBytes, "OUTPUT_LIMIT")
  assertText(response.stderr, SANDBOX_LIMITS.maxMessageBytes, "OUTPUT_LIMIT")
  if (!Array.isArray(response.files) || !Array.isArray(response.deletedFiles) ||
    response.files.length + response.deletedFiles.length > SANDBOX_LIMITS.maxFiles) {
    throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned invalid file results")
  }
  if (!response.ok && (response.files.length !== 0 || response.deletedFiles.length !== 0)) {
    throw new SandboxError("PROTOCOL_ERROR", "Failed sandbox execution cannot return changes")
  }
  const seen = new Set<string>()
  let totalFileBytes = 0
  const files: SandboxInputFile[] = response.files.map((raw: unknown) => {
    if (!isRecord(raw) || typeof raw.contentsBase64 !== "string") {
      throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned an invalid file result")
    }
    const filePath = parseFilePath(raw.path, "PROTOCOL_ERROR")
    const contents = Buffer.from(raw.contentsBase64, "base64")
    if (contents.toString("base64") !== raw.contentsBase64 || contents.byteLength > SANDBOX_LIMITS.maxFileBytes || seen.has(filePath)) {
      throw new SandboxError("PROTOCOL_ERROR", "Sandbox returned invalid or duplicate file content")
    }
    totalFileBytes += contents.byteLength
    if (totalFileBytes > SANDBOX_LIMITS.maxWritebackBytes) {
      throw new SandboxError("OUTPUT_LIMIT", "Sandbox changed-file bytes exceed their limit")
    }
    seen.add(filePath)
    return { path: filePath, contents }
  })
  const deletedFiles = response.deletedFiles.map((raw: unknown) => {
    const filePath = parseFilePath(raw, "PROTOCOL_ERROR")
    if (seen.has(filePath)) throw new SandboxError("PROTOCOL_ERROR", "Sandbox file results conflict")
    seen.add(filePath)
    return filePath
  })
  return { ok: response.ok, exitCode: response.exitCode, stdout: response.stdout, stderr: response.stderr, files, deletedFiles }
}
