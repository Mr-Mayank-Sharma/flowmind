import { randomUUID } from "node:crypto"
import { TenantWorkspace, WorkspaceError, type RelativePath } from "@flowmind/workspace"

const SNAPSHOT_ROOT = ".flowmind/snapshots"
const SNAPSHOT_ID_PATTERN = /^snap_[0-9a-f-]{36}$/u

interface SnapshotManifest {
  version: 1
  id: string
  timestamp: number
  path: string
  description?: string
}

export interface WorkspaceSnapshotRecord {
  id: string
  timestamp: number
  files: string[]
  description?: string
}

export class WorkspaceSnapshotNotFoundError extends Error {
  constructor(message = "Snapshot not found") {
    super(message)
    this.name = "WorkspaceSnapshotNotFoundError"
  }
}

export class WorkspaceSnapshotService {
  constructor(private readonly workspace: TenantWorkspace) {}

  async track(filePath: unknown, description?: string): Promise<string> {
    const path = this.workspace.relativePath(filePath)
    const content = await this.readRequired(path)
    const id = `snap_${randomUUID()}`
    const manifest: SnapshotManifest = {
      version: 1,
      id,
      timestamp: Date.now(),
      path,
      ...(description ? { description: description.slice(0, 1_000) } : {}),
    }

    await this.workspace.writeFile(this.contentPath(id), content)
    await this.workspace.writeFile(this.manifestPath(id), JSON.stringify(manifest))
    return id
  }

  async restore(id: string): Promise<boolean> {
    const manifest = await this.readManifest(id)
    const content = await this.workspace.readFile(this.contentPath(manifest.id))
    await this.workspace.writeFile(this.workspace.relativePath(manifest.path), content)
    return true
  }

  async revert(): Promise<boolean> {
    const [latest] = await this.getHistory()
    if (!latest) throw new WorkspaceSnapshotNotFoundError("No snapshots to revert")
    return this.restore(latest.id)
  }

  async diff(filePath: unknown): Promise<string> {
    const path = this.workspace.relativePath(filePath)
    const [latest] = await this.getHistory(path)
    if (!latest) return ""

    const manifest = await this.readManifest(latest.id)
    const before = Buffer.from(await this.workspace.readFile(this.contentPath(manifest.id))).toString("utf8")
    let after = ""
    try {
      after = Buffer.from(await this.workspace.readFile(path)).toString("utf8")
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.code !== "NOT_FOUND") throw error
    }
    return createTextDiff(path, before, after)
  }

  async getHistory(filePath?: unknown): Promise<WorkspaceSnapshotRecord[]> {
    const path = filePath === undefined ? undefined : this.workspace.relativePath(filePath)
    const entries = await this.workspace.listFiles()
    const manifests = entries.filter(
      (entry) => entry.kind === "file" && entry.path.startsWith(`${SNAPSHOT_ROOT}/`) && entry.path.endsWith("/manifest.json"),
    )
    const records: WorkspaceSnapshotRecord[] = []
    for (const entry of manifests) {
      try {
        const manifest = await this.readManifestFromPath(entry.path)
        if (path !== undefined && manifest.path !== path) continue
        records.push(toSnapshotRecord(manifest))
      } catch (error) {
        if (!(error instanceof WorkspaceSnapshotNotFoundError)) throw error
      }
    }
    return records.sort((left, right) => right.timestamp - left.timestamp)
  }

  private async readRequired(path: RelativePath): Promise<Uint8Array> {
    try {
      return await this.workspace.readFile(path)
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "NOT_FOUND") {
        throw new WorkspaceSnapshotNotFoundError(`File not found: ${path}`)
      }
      throw error
    }
  }

  private async readManifest(id: string): Promise<SnapshotManifest> {
    if (!SNAPSHOT_ID_PATTERN.test(id)) throw new WorkspaceSnapshotNotFoundError()
    return this.readManifestFromPath(this.manifestPath(id))
  }

  private async readManifestFromPath(path: RelativePath): Promise<SnapshotManifest> {
    let value: unknown
    try {
      value = JSON.parse(Buffer.from(await this.workspace.readFile(path)).toString("utf8"))
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "NOT_FOUND") {
        throw new WorkspaceSnapshotNotFoundError()
      }
      throw new WorkspaceSnapshotNotFoundError("Snapshot metadata is invalid")
    }
    if (!isSnapshotManifest(value)) throw new WorkspaceSnapshotNotFoundError("Snapshot metadata is invalid")
    return value
  }

  private manifestPath(id: string): RelativePath {
    if (!SNAPSHOT_ID_PATTERN.test(id)) throw new WorkspaceSnapshotNotFoundError()
    return this.workspace.relativePath(`${SNAPSHOT_ROOT}/${id}/manifest.json`)
  }

  private contentPath(id: string): RelativePath {
    if (!SNAPSHOT_ID_PATTERN.test(id)) throw new WorkspaceSnapshotNotFoundError()
    return this.workspace.relativePath(`${SNAPSHOT_ROOT}/${id}/content`)
  }
}

function isSnapshotManifest(value: unknown): value is SnapshotManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.version === 1
    && typeof record.id === "string"
    && SNAPSHOT_ID_PATTERN.test(record.id)
    && typeof record.timestamp === "number"
    && Number.isSafeInteger(record.timestamp)
    && typeof record.path === "string"
    && (record.description === undefined || typeof record.description === "string")
}

function toSnapshotRecord(manifest: SnapshotManifest): WorkspaceSnapshotRecord {
  return {
    id: manifest.id,
    timestamp: manifest.timestamp,
    files: [manifest.path],
    ...(manifest.description ? { description: manifest.description } : {}),
  }
}

function createTextDiff(path: string, before: string, after: string): string {
  if (before === after) return ""
  const beforeLines = before.split("\n")
  const afterLines = after.split("\n")
  return [
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
    ...beforeLines.map((line) => `-${line}`),
    ...afterLines.map((line) => `+${line}`),
  ].join("\n")
}
