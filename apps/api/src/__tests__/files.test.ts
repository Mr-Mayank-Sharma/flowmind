import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn() },
    orgSubscription: { findUnique: vi.fn() },
    session: { count: vi.fn() },
    pipeline: { count: vi.fn() },
  },
}));

vi.mock("@flowmind/db", () => ({ prisma: mocks.prisma }));

import { filesRouter } from "../routers/files";

let workspaceBase: string;
let previousWorkspaceRoot: string | undefined;

function caller(userId: string | null) {
  return filesRouter.createCaller({
    prisma: mocks.prisma,
    userId,
    hostClient: null,
    req: { method: "GET", headers: {} },
    res: {},
  } as never);
}

beforeEach(async () => {
  previousWorkspaceRoot = process.env.WORKSPACE_ROOT;
  workspaceBase = await mkdtemp(path.join(os.tmpdir(), "flowmind-api-workspace-"));
  process.env.WORKSPACE_ROOT = workspaceBase;
  vi.clearAllMocks();
  mocks.prisma.user.findUnique.mockResolvedValue({ id: "owner-a", tier: "FREE", orgId: null, role: "USER" });
  mocks.prisma.orgSubscription.findUnique.mockResolvedValue(null);
  mocks.prisma.session.count.mockResolvedValue(0);
  mocks.prisma.pipeline.count.mockResolvedValue(0);
});

afterEach(async () => {
  if (previousWorkspaceRoot === undefined) delete process.env.WORKSPACE_ROOT;
  else process.env.WORKSPACE_ROOT = previousWorkspaceRoot;
  await rm(workspaceBase, { recursive: true, force: true });
});

describe("filesRouter canonical workspace", () => {
  it("rejects unauthenticated operations before provisioning an owner workspace", async () => {
    const unauthenticated = caller(null);
    await expect(unauthenticated.list({ dir: "/" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(unauthenticated.read({ file: "notes.txt" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(unauthenticated.write({ file: "notes.txt", content: "nope" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(unauthenticated.delete({ file: "notes.txt" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await readdir(workspaceBase)).toEqual([]);
  });

  it("writes, lists, reads and deletes through the owner workspace", async () => {
    const owner = caller("owner-a");

    expect(await owner.write({ file: "notes/hello.txt", content: "hello" })).toEqual({ success: true });
    const listing = await owner.list({ dir: "/" });
    expect(listing.path).toBe("/");
    expect(listing.children).toEqual([
      {
        name: "notes",
        type: "folder",
        children: [{ name: "hello.txt", type: "file", size: 5, modifiedAt: expect.any(String) }],
      },
    ]);

    await expect(owner.read({ file: "/notes/hello.txt" })).resolves.toMatchObject({ content: "hello", size: 5 });
    expect(await owner.delete({ file: "notes/hello.txt" })).toEqual({ success: true });
    await expect(owner.read({ file: "notes/hello.txt" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("preserves subtree responses, tree depth and visible child bounds", async () => {
    const owner = caller("owner-a");
    await owner.write({ file: "a/b/c/d/e/f/hello.txt", content: "hello" });
    const ownerRoot = path.join(workspaceBase, "owner-a");
    await mkdir(path.join(ownerRoot, "many"), { mode: 0o700 });
    await Promise.all(
      Array.from({ length: 52 }, (_, index) => writeFile(path.join(ownerRoot, "many", `file-${String(index).padStart(2, "0")}.txt`), "x")),
    );
    await writeFile(path.join(ownerRoot, "many", ".hidden.txt"), "hidden");
    await writeFile(path.join(ownerRoot, "many", "credentials.json"), "private");

    expect((await owner.list({ dir: "/many" })).children).toEqual(
      Array.from({ length: 50 }, (_, index) => ({
        name: `file-${String(index).padStart(2, "0")}.txt`, type: "file", size: 1, modifiedAt: expect.any(String),
      })),
    );
    expect((await owner.list({ dir: "/a" })).children).toEqual([
      { name: "b", type: "folder", children: [
        { name: "c", type: "folder", children: [
          { name: "d", type: "folder", children: [
            { name: "e", type: "folder", children: [
              { name: "f", type: "folder", children: [{ name: "...", type: "more" }] },
            ] },
          ] },
        ] },
      ] },
    ]);
  });

  it("reports an unavailable managed root instead of returning an empty listing or host paths", async () => {
    const aliasedRoot = path.join(workspaceBase, "alias");
    await symlink(workspaceBase, aliasedRoot);
    process.env.WORKSPACE_ROOT = aliasedRoot;

    await expect(caller("owner-a").list({ dir: "/" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED", message: "Workspace is unavailable",
    });
    expect(await readdir(workspaceBase)).toEqual(["alias"]);
  });

  it("keeps owner workspaces isolated and rejects traversal", async () => {
    await caller("owner-a").write({ file: "private.txt", content: "owner-a" });

    await expect(caller("owner-b").list({ dir: "/" })).resolves.toMatchObject({ children: [] });
    await expect(caller("owner-b").read({ file: "private.txt" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller("owner-b").read({ file: "../owner-a/private.txt" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller("owner-b").write({ file: "../owner-a/overwritten.txt", content: "nope" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("fails closed for symlinks and hard links without touching outside content", async () => {
    await caller("owner-a").write({ file: "safe.txt", content: "safe" });
    const ownerRoot = path.join(workspaceBase, "owner-a");
    const outsideFile = path.join(workspaceBase, "outside.txt");
    await writeFile(outsideFile, "outside");
    await symlink(outsideFile, path.join(ownerRoot, "linked.txt"));
    await link(outsideFile, path.join(ownerRoot, "hard-linked.txt"));

    await expect(caller("owner-a").list({ dir: "/" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").read({ file: "linked.txt" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").write({ file: "hard-linked.txt", content: "changed" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").delete({ file: "hard-linked.txt" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("outside");
  });

  it("enforces canonical read and write bounds", async () => {
    await expect(caller("owner-a").write({ file: "large.txt", content: "x".repeat(1_048_577) })).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });

    const ownerRoot = path.join(workspaceBase, "owner-a");
    await mkdir(ownerRoot, { recursive: true, mode: 0o700 });
    await writeFile(path.join(ownerRoot, "large.txt"), Buffer.alloc(1_048_577, 120));
    await expect(caller("owner-a").read({ file: "large.txt" })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects listings that exceed the canonical entry bound", async () => {
    const ownerRoot = path.join(workspaceBase, "owner-a");
    await mkdir(ownerRoot, { recursive: true, mode: 0o700 });
    await Promise.all(
      Array.from({ length: 1_001 }, (_, index) => writeFile(path.join(ownerRoot, `file-${index}.txt`), "x")),
    );

    await expect(caller("owner-a").list({ dir: "/" })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects sensitive path components consistently", async () => {
    await expect(caller("owner-a").list({ dir: "/secrets" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").read({ file: "configs/secret/token.txt" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").write({ file: "configs/.env.local", content: "secret" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller("owner-a").delete({ file: "credentials.json" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
