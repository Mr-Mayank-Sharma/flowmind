import { constants } from "node:fs"
import { randomUUID } from "node:crypto"
import { type FileHandle, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises"
import path from "node:path"

const MAX_OWNER_ID_BYTES = 128
const MAX_PATH_BYTES = 4_096
const MAX_COMPONENT_BYTES = 255
const MAX_DEPTH = 32
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const DIRECTORY = constants.O_DIRECTORY ?? 0
const DESCRIPTOR_ROOT = "/proc/self/fd"

const DEFAULT_LIMITS = {
  maxFileBytes: 1 * 1024 * 1024,
  maxWriteBytes: 1 * 1024 * 1024,
  maxEntries: 1_000,
  maxDepth: 8,
} as const

export type WorkspaceErrorCode =
  | "INVALID_OWNER"
  | "INVALID_ROOT"
  | "INVALID_PATH"
  | "OUTSIDE_ROOT"
  | "NOT_FOUND"
  | "NOT_REGULAR_FILE"
  | "SYMLINK_NOT_ALLOWED"
  | "LIMIT_EXCEEDED"
  | "CONFINEMENT_UNAVAILABLE"
  | "IO_ERROR"

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message)
    this.name = "WorkspaceError"
    this.code = code
  }
}

declare const relativePathBrand: unique symbol
export type RelativePath = string & { readonly [relativePathBrand]: "RelativePath" }

export interface WorkspaceLimits {
  readonly maxFileBytes: number
  readonly maxWriteBytes: number
  readonly maxEntries: number
  readonly maxDepth: number
}

export interface TenantWorkspaceOptions {
  readonly ownerId: string
  readonly rootPath: string
  readonly limits?: Partial<WorkspaceLimits>
}

export interface ManagedWorkspaceOptions {
  readonly ownerId: string
  readonly basePath: string
  readonly limits?: Partial<WorkspaceLimits>
}

export type WorkspaceRootPreflightStatus = "ready" | "missing" | "blocked"

export interface WorkspaceRootPreflight {
  readonly status: WorkspaceRootPreflightStatus
  readonly reason: string
  readonly basePath: string
  readonly ownerPath: string
}

export interface WorkspaceEntry {
  readonly path: RelativePath
  readonly kind: "file" | "directory"
  readonly sizeBytes: number | null
}

export interface WorkspaceEntryWithMetadata extends WorkspaceEntry {
  readonly modifiedAt: string
}

export interface WorkspaceFileContents {
  readonly content: Uint8Array
  readonly sizeBytes: number
  readonly modifiedAt: string
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = DEFAULT_LIMITS

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return isRecord(value) && typeof value.code === "string"
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    if (character < " " || character === "\u007f") return true
  }
  return false
}

function validatePositiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new WorkspaceError("LIMIT_EXCEEDED", `${field} must be a positive safe integer`)
  }
  return value
}

function validateOwnerId(ownerId: unknown): string {
  if (typeof ownerId !== "string" || ownerId.length === 0 || ownerId !== ownerId.trim()) {
    throw new WorkspaceError("INVALID_OWNER", "Workspace owner is invalid")
  }
  if (
    Buffer.byteLength(ownerId, "utf8") > MAX_OWNER_ID_BYTES ||
    hasControlCharacter(ownerId) ||
    ownerId.includes("/") ||
    ownerId.includes("\\") ||
    ownerId.includes(":") ||
    ownerId === "." ||
    ownerId === ".."
  ) {
    throw new WorkspaceError("INVALID_OWNER", "Workspace owner is invalid")
  }
  return ownerId
}

function validateRootPath(rootPath: unknown): string {
  if (typeof rootPath !== "string" || rootPath.length === 0 || !path.isAbsolute(rootPath)) {
    throw new WorkspaceError("INVALID_ROOT", "Workspace root is invalid")
  }
  if (hasControlCharacter(rootPath)) {
    throw new WorkspaceError("INVALID_ROOT", "Workspace root is invalid")
  }
  return path.resolve(rootPath)
}

function assertDescriptorConfinementAvailable(): void {
  if (process.platform !== "linux" || NOFOLLOW === 0 || DIRECTORY === 0) {
    throw new WorkspaceError("CONFINEMENT_UNAVAILABLE", "Descriptor-confined workspace I/O is unavailable")
  }
}

function validateLimits(limits: Partial<WorkspaceLimits> | undefined): WorkspaceLimits {
  const merged = { ...DEFAULT_LIMITS, ...limits }
  return {
    maxFileBytes: validatePositiveInteger(merged.maxFileBytes, "maxFileBytes"),
    maxWriteBytes: validatePositiveInteger(merged.maxWriteBytes, "maxWriteBytes"),
    maxEntries: validatePositiveInteger(merged.maxEntries, "maxEntries"),
    maxDepth: Math.min(validatePositiveInteger(merged.maxDepth, "maxDepth"), MAX_DEPTH),
  }
}

function isWindowsReservedName(component: string): boolean {
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(component)
}

export function parseRelativePath(input: unknown): RelativePath {
  if (typeof input !== "string" || input.length === 0) {
    throw new WorkspaceError("INVALID_PATH", "Workspace path must be a non-empty relative path")
  }
  if (Buffer.byteLength(input, "utf8") > MAX_PATH_BYTES || hasControlCharacter(input)) {
    throw new WorkspaceError("INVALID_PATH", "Workspace path exceeds its bounds")
  }
  if (input.startsWith("/") || input.includes("\\") || input.includes(":")) {
    throw new WorkspaceError("INVALID_PATH", "Workspace path must use relative POSIX components")
  }

  const components = input.split("/")
  if (components.length > MAX_DEPTH || components.some((component) => component.length === 0)) {
    throw new WorkspaceError("INVALID_PATH", "Workspace path has invalid depth or components")
  }
  for (const component of components) {
    if (
      component === "." ||
      component === ".." ||
      component.endsWith(".") ||
      component.endsWith(" ") ||
      Buffer.byteLength(component, "utf8") > MAX_COMPONENT_BYTES ||
      isWindowsReservedName(component)
    ) {
      throw new WorkspaceError("INVALID_PATH", "Workspace path has an invalid component")
    }
  }
  return components.join("/") as RelativePath
}

function mapFilesystemError(error: unknown, operation: string): WorkspaceError {
  if (error instanceof WorkspaceError) return error
  if (isNodeError(error)) {
    if (error.code === "ENOENT") return new WorkspaceError("NOT_FOUND", `Workspace ${operation} target was not found`)
    if (error.code === "ELOOP") return new WorkspaceError("SYMLINK_NOT_ALLOWED", `Workspace ${operation} target is not allowed`)
    if (error.code === "EISDIR" || error.code === "ENOTDIR") {
      return new WorkspaceError("NOT_REGULAR_FILE", `Workspace ${operation} target is not a regular file`)
    }
  }
  return new WorkspaceError("IO_ERROR", `Workspace ${operation} failed`)
}

function isSecureDirectoryMode(mode: number): boolean {
  return (mode & 0o022) === 0
}

async function inspectManagedDirectory(directoryPath: string, label: string): Promise<"ready" | "missing" | WorkspaceRootPreflight> {
  let metadata
  try {
    metadata = await lstat(directoryPath)
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return "missing"
    throw mapFilesystemError(error, `${label} preflight`)
  }
  if (metadata.isSymbolicLink()) {
    return {
      status: "blocked",
      reason: `${label}-symlink`,
      basePath: directoryPath,
      ownerPath: directoryPath,
    }
  }
  if (!metadata.isDirectory()) {
    return {
      status: "blocked",
      reason: `${label}-not-directory`,
      basePath: directoryPath,
      ownerPath: directoryPath,
    }
  }
  if (!isSecureDirectoryMode(metadata.mode)) {
    return {
      status: "blocked",
      reason: `${label}-permissions`,
      basePath: directoryPath,
      ownerPath: directoryPath,
    }
  }
  const canonicalPath = await realpath(directoryPath)
  if (canonicalPath !== directoryPath) {
    return {
      status: "blocked",
      reason: `${label}-aliased`,
      basePath: directoryPath,
      ownerPath: directoryPath,
    }
  }
  return "ready"
}

export async function preflightManagedWorkspaceRoot(options: ManagedWorkspaceOptions): Promise<WorkspaceRootPreflight> {
  const ownerId = validateOwnerId(options.ownerId)
  const basePath = validateRootPath(options.basePath)
  const ownerPath = path.join(basePath, ownerId)
  assertContained(basePath, ownerPath)

  const base = await inspectManagedDirectory(basePath, "base")
  if (typeof base === "object") return { ...base, basePath, ownerPath }
  if (base === "missing") {
    return { status: "missing", reason: "base-missing", basePath, ownerPath }
  }

  const owner = await inspectManagedDirectory(ownerPath, "owner")
  if (typeof owner === "object") return { ...owner, basePath, ownerPath }
  if (owner === "missing") return { status: "missing", reason: "owner-missing", basePath, ownerPath }
  return { status: "ready", reason: "verified", basePath, ownerPath }
}

export async function openManagedTenantWorkspace(options: ManagedWorkspaceOptions): Promise<TenantWorkspace> {
  const initial = await preflightManagedWorkspaceRoot(options)
  if (initial.status === "blocked") {
    throw new WorkspaceError("INVALID_ROOT", "Managed workspace root failed preflight")
  }
  if (initial.status === "missing") {
    try {
      await mkdir(initial.basePath, { recursive: true, mode: 0o700 })
      await mkdir(initial.ownerPath, { recursive: false, mode: 0o700 })
    } catch (error) {
      const concurrent = await preflightManagedWorkspaceRoot(options)
      if (concurrent.status !== "ready") {
        throw mapFilesystemError(error, "workspace provisioning")
      }
    }
  }
  const verified = await preflightManagedWorkspaceRoot(options)
  if (verified.status !== "ready") {
    throw new WorkspaceError("INVALID_ROOT", "Managed workspace root failed post-provisioning preflight")
  }
  return TenantWorkspace.open({ ownerId: options.ownerId, rootPath: verified.ownerPath, limits: options.limits })
}

function assertContained(rootPath: string, candidatePath: string): void {
  const relative = path.relative(rootPath, candidatePath)
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) return
  throw new WorkspaceError("OUTSIDE_ROOT", "Workspace path is outside the owner workspace")
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? Buffer.from(value, "utf8") : value
}

export async function openTenantWorkspace(options: TenantWorkspaceOptions): Promise<TenantWorkspace> {
  return TenantWorkspace.open(options)
}

export class TenantWorkspace {
  static async open(options: TenantWorkspaceOptions): Promise<TenantWorkspace> {
    assertDescriptorConfinementAvailable()
    const ownerId = validateOwnerId(options.ownerId)
    const configuredRoot = validateRootPath(options.rootPath)
    const limits = validateLimits(options.limits)

    let rootHandle: FileHandle | undefined
    try {
      await mkdir(configuredRoot, { recursive: true, mode: 0o700 })
      const canonicalRoot = await realpath(configuredRoot)
      rootHandle = await open(canonicalRoot, constants.O_RDONLY | DIRECTORY | NOFOLLOW)
      const metadata = await rootHandle.stat()
      if (!metadata.isDirectory()) throw new WorkspaceError("INVALID_ROOT", "Workspace root is not a directory")
      return new TenantWorkspace(ownerId, canonicalRoot, limits, rootHandle)
    } catch (error) {
      await rootHandle?.close().catch(() => undefined)
      throw mapFilesystemError(error, "initialization")
    }
  }

  private constructor(
    readonly ownerId: string,
    private readonly rootPath: string,
    readonly limits: WorkspaceLimits,
    private readonly rootHandle: FileHandle,
  ) {}

  async close(): Promise<void> {
    await this.rootHandle.close().catch(() => undefined)
  }

  relativePath(input: unknown): RelativePath {
    return parseRelativePath(input)
  }

  async readFile(input: RelativePath): Promise<Uint8Array> {
    const result = await this.readFileWithMetadata(input)
    return result.content
  }

  async readFileWithMetadata(input: RelativePath): Promise<WorkspaceFileContents> {
    const relativePath = parseRelativePath(input)
    const components = relativePath.split("/")
    const parent = await this.openParentDirectory(relativePath)
    let handle: FileHandle | undefined
    try {
      handle = await this.openRegularFile(parent.handle, components[components.length - 1]!, "read")
      const metadata = await handle.stat()
      if (metadata.size > this.limits.maxFileBytes) {
        throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace file exceeds the read limit")
      }
      const chunks: Buffer[] = []
      let totalBytes = 0
      while (true) {
        const remaining = this.limits.maxFileBytes + 1 - totalBytes
        const buffer = Buffer.alloc(Math.min(64 * 1024, remaining))
        const result = await handle.read(buffer, 0, buffer.length, null)
        if (result.bytesRead === 0) break
        chunks.push(buffer.subarray(0, result.bytesRead))
        totalBytes += result.bytesRead
        if (totalBytes > this.limits.maxFileBytes) {
          throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace file exceeds the read limit")
        }
      }
      return {
        content: Buffer.concat(chunks, totalBytes),
        sizeBytes: metadata.size,
        modifiedAt: metadata.mtime.toISOString(),
      }
    } catch (error) {
      throw mapFilesystemError(error, "read")
    } finally {
      await handle?.close().catch(() => undefined)
      await this.closeTemporaryHandle(parent)
    }
  }

  async readText(input: RelativePath): Promise<string> {
    return Buffer.from(await this.readFile(input)).toString("utf8")
  }

  async writeFile(input: RelativePath, value: string | Uint8Array): Promise<void> {
    const bytes = toBytes(value)
    if (bytes.byteLength > this.limits.maxWriteBytes) {
      throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace file exceeds the write limit")
    }
    const relativePath = parseRelativePath(input)
    const components = relativePath.split("/")
    const parent = await this.ensureParentDirectories(relativePath)
    const temporaryName = `.flowmind-write-${randomUUID()}`
    const temporaryPath = this.descriptorChildPath(parent.handle, temporaryName)
    let temporaryHandle: FileHandle | undefined
    try {
      temporaryHandle = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
      await temporaryHandle.writeFile(bytes)
      await temporaryHandle.close()
      temporaryHandle = undefined

      const targetPath = this.descriptorChildPath(parent.handle, components[components.length - 1]!)
      try {
        const metadata = await lstat(targetPath)
        if (metadata.isSymbolicLink()) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace links are not allowed")
        if (!metadata.isFile()) throw new WorkspaceError("NOT_REGULAR_FILE", "Workspace target is not a regular file")
        if (metadata.nlink > 1) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace hard links are not allowed")
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") throw error
      }
      await rename(temporaryPath, targetPath)
    } catch (error) {
      throw mapFilesystemError(error, "write")
    } finally {
      await temporaryHandle?.close().catch(() => undefined)
      await unlink(temporaryPath).catch(() => undefined)
      await this.closeTemporaryHandle(parent)
    }
  }

  async deleteFile(input: RelativePath): Promise<void> {
    const relativePath = parseRelativePath(input)
    const components = relativePath.split("/")
    const parent = await this.openParentDirectory(relativePath)
    try {
      const targetPath = this.descriptorChildPath(parent.handle, components[components.length - 1]!)
      const metadata = await lstat(targetPath)
      if (metadata.isSymbolicLink()) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace links are not allowed")
      if (!metadata.isFile()) throw new WorkspaceError("NOT_REGULAR_FILE", "Workspace target is not a regular file")
      if (metadata.nlink > 1) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace hard links are not allowed")
      await unlink(targetPath)
    } catch (error) {
      throw mapFilesystemError(error, "delete")
    } finally {
      await this.closeTemporaryHandle(parent)
    }
  }

  async listFiles(): Promise<WorkspaceEntry[]>
  async listFiles(options: { readonly includeMetadata: true }): Promise<WorkspaceEntryWithMetadata[]>
  async listFiles(options: { readonly includeMetadata?: boolean } = {}): Promise<WorkspaceEntry[]> {
    const entries: Array<WorkspaceEntry | WorkspaceEntryWithMetadata> = []
    try {
      await this.listDirectory(this.rootHandle, "", 0, entries, options.includeMetadata === true)
      return entries
    } catch (error) {
      throw mapFilesystemError(error, "list")
    }
  }

  private descriptorChildPath(parent: FileHandle, component: string): string {
    return `${DESCRIPTOR_ROOT}/${parent.fd}/${component}`
  }

  private async openDirectoryChild(parent: FileHandle, component: string): Promise<FileHandle> {
    const childPath = this.descriptorChildPath(parent, component)
    try {
      return await open(childPath, constants.O_RDONLY | DIRECTORY | NOFOLLOW)
    } catch (error) {
      if (isNodeError(error) && (error.code === "ELOOP" || error.code === "ENOTDIR")) {
        const metadata = await lstat(childPath).catch(() => undefined)
        if (metadata?.isSymbolicLink()) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace links are not allowed")
      }
      throw error
    }
  }

  private async openParentDirectory(input: RelativePath): Promise<{ handle: FileHandle; temporary: boolean }> {
    const components = parseRelativePath(input).split("/")
    let current = this.rootHandle
    let temporary = false
    try {
      for (const component of components.slice(0, -1)) {
        const next = await this.openDirectoryChild(current, component)
        if (temporary) await current.close()
        current = next
        temporary = true
      }
      return { handle: current, temporary }
    } catch (error) {
      if (temporary) await current.close().catch(() => undefined)
      throw mapFilesystemError(error, "open")
    }
  }

  private async ensureParentDirectories(input: RelativePath): Promise<{ handle: FileHandle; temporary: boolean }> {
    const components = parseRelativePath(input).split("/")
    let current = this.rootHandle
    let temporary = false
    try {
      for (const component of components.slice(0, -1)) {
        let next: FileHandle
        try {
          next = await this.openDirectoryChild(current, component)
        } catch (error) {
          if (!isNodeError(error) || error.code !== "ENOENT") throw error
          await mkdir(this.descriptorChildPath(current, component), { mode: 0o700 })
          next = await this.openDirectoryChild(current, component)
        }
        if (temporary) await current.close()
        current = next
        temporary = true
      }
      return { handle: current, temporary }
    } catch (error) {
      if (temporary) await current.close().catch(() => undefined)
      throw mapFilesystemError(error, "open")
    }
  }

  private async closeTemporaryHandle(parent: { handle: FileHandle; temporary: boolean }): Promise<void> {
    if (parent.temporary) await parent.handle.close().catch(() => undefined)
  }

  private async openRegularFile(parent: FileHandle, component: string, operation: string): Promise<FileHandle> {
    let handle: FileHandle | undefined
    try {
      handle = await open(this.descriptorChildPath(parent, component), constants.O_RDONLY | NOFOLLOW)
      const metadata = await handle.stat()
      if (!metadata.isFile()) {
        throw new WorkspaceError("NOT_REGULAR_FILE", `Workspace ${operation} target is not a regular file`)
      }
      if (metadata.nlink > 1) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace hard links are not allowed")
      return handle
    } catch (error) {
      await handle?.close().catch(() => undefined)
      throw mapFilesystemError(error, operation)
    }
  }

  private async listDirectory(
    directory: FileHandle,
    relativeDirectory: string,
    depth: number,
    entries: Array<WorkspaceEntry | WorkspaceEntryWithMetadata>,
    includeMetadata: boolean,
  ): Promise<void> {
    if (depth > this.limits.maxDepth) {
      throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace directory depth exceeds the list limit")
    }
    const directoryMetadata = await directory.stat()
    if (!directoryMetadata.isDirectory()) {
      throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace directory is not a real directory")
    }
    const children = await readdir(`${DESCRIPTOR_ROOT}/${directory.fd}`, { withFileTypes: true })
    children.sort((left, right) => left.name.localeCompare(right.name))
    for (const child of children) {
      if (entries.length >= this.limits.maxEntries) {
        throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace listing exceeds the entry limit")
      }
      const relativePath = parseRelativePath(relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name)
      if (child.isSymbolicLink()) {
        throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace links are not allowed")
      }
      if (child.isDirectory()) {
        const childDirectory = await this.openDirectoryChild(directory, child.name)
        try {
          const childMetadata = await childDirectory.stat()
          const entry = { path: relativePath, kind: "directory" as const, sizeBytes: null }
          entries.push(includeMetadata ? { ...entry, modifiedAt: childMetadata.mtime.toISOString() } : entry)
          await this.listDirectory(childDirectory, relativePath, depth + 1, entries, includeMetadata)
        } finally {
          await childDirectory.close().catch(() => undefined)
        }
        continue
      }
      if (!child.isFile()) throw new WorkspaceError("NOT_REGULAR_FILE", "Workspace contains an unsupported entry")
      const metadata = await lstat(this.descriptorChildPath(directory, child.name))
      if (!metadata.isFile()) throw new WorkspaceError("NOT_REGULAR_FILE", "Workspace contains an unsupported entry")
      if (metadata.nlink > 1) throw new WorkspaceError("SYMLINK_NOT_ALLOWED", "Workspace hard links are not allowed")
      if (metadata.size > this.limits.maxFileBytes) throw new WorkspaceError("LIMIT_EXCEEDED", "Workspace file exceeds the read limit")
      const entry = { path: relativePath, kind: "file" as const, sizeBytes: metadata.size }
      entries.push(includeMetadata ? { ...entry, modifiedAt: metadata.mtime.toISOString() } : entry)
    }
  }
}
