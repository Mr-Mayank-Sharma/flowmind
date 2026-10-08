import { WorkspaceError, parseRelativePath, type RelativePath, type TenantWorkspace, type WorkspaceEntryWithMetadata } from "@flowmind/workspace";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, protectedProcedure } from "../middleware/trpc";
import { withOwnerWorkspace } from "../services/tenant-workspace";

const MAX_TREE_DEPTH = 4;
const MAX_CHILDREN = 50;
const BLOCKED_PATTERNS = [/^\.env/i, /secret/i, /credential/i, /\.pem$/i, /\.key$/i];

type FileTreeEntry =
  | { name: string; type: "file"; size: number; modifiedAt: string }
  | { name: string; type: "folder"; children: FileTreeEntry[] }
  | { name: "..."; type: "more" };

function normalizePublicPath(input: string): string {
  return input.replace(/^[/\\]+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

function isBlockedComponent(component: string): boolean {
  return BLOCKED_PATTERNS.some((pattern) => pattern.test(component));
}

function assertNotBlocked(input: string): void {
  const normalized = normalizePublicPath(input);
  if (normalized.split("/").some(isBlockedComponent)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Access to this file is not allowed" });
  }
}

function parsePublicFilePath(input: string, operation: "read" | "write" | "delete"): RelativePath {
  try {
    assertNotBlocked(input);
    return parseRelativePath(normalizePublicPath(input));
  } catch (error) {
    throw workspaceErrorToTrpc(error, operation);
  }
}

function parsePublicDirectoryPath(input: string): RelativePath | null {
  try {
    const normalized = normalizePublicPath(input);
    if (!normalized) return null;
    assertNotBlocked(normalized);
    return parseRelativePath(normalized);
  } catch (error) {
    throw workspaceErrorToTrpc(error, "list");
  }
}

function workspaceErrorToTrpc(error: unknown, operation: "list" | "read" | "write" | "delete"): TRPCError {
  if (error instanceof TRPCError) return error;
  if (!(error instanceof WorkspaceError)) {
    return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Failed to ${operation} workspace file` });
  }

  switch (error.code) {
    case "INVALID_PATH":
    case "OUTSIDE_ROOT":
      return new TRPCError({
        code: operation === "list" || operation === "write" ? "BAD_REQUEST" : "NOT_FOUND",
        message: operation === "list" ? "Invalid directory" : operation === "write" ? "Invalid file path" : "File not found",
      });
    case "NOT_FOUND":
      return new TRPCError({
        code: "NOT_FOUND",
        message: operation === "list" ? "Invalid directory" : "File not found",
      });
    case "NOT_REGULAR_FILE":
      return new TRPCError({
        code: operation === "list" ? "BAD_REQUEST" : "NOT_FOUND",
        message: operation === "list" ? "Invalid directory" : "File not found",
      });
    case "SYMLINK_NOT_ALLOWED":
      return new TRPCError({ code: "FORBIDDEN", message: "Access to this file is not allowed" });
    case "LIMIT_EXCEEDED":
      return new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "Workspace operation exceeds its configured limits" });
    case "CONFINEMENT_UNAVAILABLE":
      return new TRPCError({ code: "PRECONDITION_FAILED", message: "Workspace confinement is unavailable" });
    case "INVALID_OWNER":
    case "INVALID_ROOT":
      return new TRPCError({ code: "PRECONDITION_FAILED", message: "Workspace is unavailable" });
    case "IO_ERROR":
      return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Failed to ${operation} workspace file` });
    default:
      return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Failed to ${operation} workspace file` });
  }
}

async function withTenantWorkspace<T>(
  ownerId: string,
  operation: "list" | "read" | "write" | "delete",
  action: (workspace: TenantWorkspace) => Promise<T>,
): Promise<T> {
  try {
    return await withOwnerWorkspace(ownerId, action);
  } catch (error) {
    throw workspaceErrorToTrpc(error, operation);
  }
}

function isVisibleEntry(entry: WorkspaceEntryWithMetadata): boolean {
  return entry.path.split("/").every((component) => !component.startsWith(".") && !isBlockedComponent(component));
}

function parentPath(relativePath: string): string {
  const separator = relativePath.lastIndexOf("/");
  return separator === -1 ? "" : relativePath.slice(0, separator);
}

function fileName(relativePath: string): string {
  const separator = relativePath.lastIndexOf("/");
  return separator === -1 ? relativePath : relativePath.slice(separator + 1);
}

function buildTree(entries: readonly WorkspaceEntryWithMetadata[], directoryPath: string, depth = 0): FileTreeEntry[] {
  if (depth > MAX_TREE_DEPTH) return [{ name: "...", type: "more" }];

  return entries
    .filter((entry) => parentPath(entry.path) === directoryPath && isVisibleEntry(entry))
    .sort((left, right) => left.path.localeCompare(right.path))
    .slice(0, MAX_CHILDREN)
    .map((entry) => {
      const name = fileName(entry.path);
      if (entry.kind === "directory") {
        return { name, type: "folder" as const, children: buildTree(entries, entry.path, depth + 1) };
      }
      return { name, type: "file" as const, size: entry.sizeBytes ?? 0, modifiedAt: entry.modifiedAt };
    });
}

function ensureDirectoryExists(entries: readonly WorkspaceEntryWithMetadata[], directoryPath: RelativePath | null): void {
  if (directoryPath === null) return;
  const entry = entries.find((candidate) => candidate.path === directoryPath);
  if (!entry || entry.kind !== "directory") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid directory" });
  }
}

export const filesRouter = router({
  list: protectedProcedure
    .input(z.object({ dir: z.string().default("/") }))
    .query(async ({ input, ctx }) => {
      const directoryPath = parsePublicDirectoryPath(input.dir);
      return withTenantWorkspace(ctx.userId!, "list", async (workspace) => {
        const entries = await workspace.listFiles({ includeMetadata: true });
        ensureDirectoryExists(entries, directoryPath);
        return { path: input.dir, children: buildTree(entries, directoryPath ?? "") };
      });
    }),

  read: protectedProcedure
    .input(z.object({ file: z.string() }))
    .query(async ({ input, ctx }) => {
      const filePath = parsePublicFilePath(input.file, "read");
      return withTenantWorkspace(ctx.userId!, "read", async (workspace) => {
        const result = await workspace.readFileWithMetadata(filePath);
        return {
          content: Buffer.from(result.content).toString("utf8"),
          size: result.sizeBytes,
          modifiedAt: result.modifiedAt,
        };
      });
    }),

  write: protectedProcedure
    .input(z.object({ file: z.string(), content: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const filePath = parsePublicFilePath(input.file, "write");
      return withTenantWorkspace(ctx.userId!, "write", async (workspace) => {
        await workspace.writeFile(filePath, input.content);
        return { success: true };
      });
    }),

  delete: protectedProcedure
    .input(z.object({ file: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const filePath = parsePublicFilePath(input.file, "delete");
      return withTenantWorkspace(ctx.userId!, "delete", async (workspace) => {
        await workspace.deleteFile(filePath);
        return { success: true };
      });
    }),
});
