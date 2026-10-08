import os from "node:os"
import path from "node:path"
import { openManagedTenantWorkspace, type TenantWorkspace } from "@flowmind/workspace"

const DEFAULT_WORKSPACE_BASE = path.join(os.homedir(), ".flowmind", "workspace")

export function workspaceBasePath(): string {
  return path.resolve(process.env.WORKSPACE_ROOT || DEFAULT_WORKSPACE_BASE)
}

export function openOwnerWorkspace(ownerId: string): Promise<TenantWorkspace> {
  return openManagedTenantWorkspace({ ownerId, basePath: workspaceBasePath() })
}

export async function withOwnerWorkspace<T>(ownerId: string, action: (workspace: TenantWorkspace) => Promise<T>): Promise<T> {
  const workspace = await openOwnerWorkspace(ownerId)
  try {
    return await action(workspace)
  } finally {
    await workspace.close()
  }
}
