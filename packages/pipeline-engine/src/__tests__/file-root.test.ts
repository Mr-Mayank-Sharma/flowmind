import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assertWithinRoot, resolveWithinRoot } from "../file-root"

describe("pipeline file containment", () => {
  let workspace: string
  let root: string
  let outside: string

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "flowmind-containment-"))
    root = path.join(workspace, "root")
    outside = path.join(workspace, "root-other")
    fs.mkdirSync(root)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, "secret.txt"), "private")
  })

  afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }))

  it.each(["/etc/passwd", "C:/Windows/win.ini", "C:\\Windows\\win.ini", "C:secret.txt", "\\\\server\\share\\file", "\\Windows\\win.ini"])(
    "rejects absolute and drive-qualified paths on every host: %s",
    (file) => expect(() => resolveWithinRoot(root, file)).toThrow(/absolute|drive-qualified/i),
  )

  it.each(["../root-other/secret.txt", "..\\root-other\\secret.txt", "nested/../../secret.txt", "nested\\..\\..\\secret.txt"])(
    "rejects traversal on every host: %s",
    (file) => expect(() => resolveWithinRoot(root, file)).toThrow(/escapes/i),
  )

  it.each(["", "   ", "file\0.txt"])("rejects invalid file names: %s", (file) => {
    expect(() => resolveWithinRoot(root, file)).toThrow(/file path/i)
  })

  it.each(["NUL", "con.txt", "nested/LPT1.log", "file.txt:secret", "COM¹.txt"])("rejects device and stream paths: %s", (file) => {
    expect(() => resolveWithinRoot(root, file)).toThrow(/device|stream/i)
  })

  it.each(["new/.. /../outside.txt", "new/.../outside.txt", "file.txt.", "file.txt "])("rejects ambiguous Windows-normalized paths: %s", (file) => {
    expect(() => resolveWithinRoot(root, file)).toThrow(/trailing dots or spaces/i)
  })

  it("resolves nested files that do not exist yet", () => {
    expect(resolveWithinRoot(root + path.sep, "new/nested/file.txt")).toBe(path.join(root, "new/nested/file.txt"))
    expect(resolveWithinRoot(root, "new\\nested\\file.txt")).toBe(path.join(root, "new/nested/file.txt"))
  })

  it("rejects directory symlinks escaping the root, including new write targets", () => {
    fs.symlinkSync(outside, path.join(root, "link"), "junction")
    expect(() => resolveWithinRoot(root, "link/secret.txt")).toThrow(/escapes/i)
    expect(() => resolveWithinRoot(root, "link/new/nested.txt")).toThrow(/escapes/i)
    expect(() => assertWithinRoot(root, path.join(root, "link/secret.txt"))).toThrow(/escapes/i)
  })

  it("rejects file symlinks escaping the root", () => {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file.txt"))
    expect(() => resolveWithinRoot(root, "file.txt")).toThrow(/escapes/i)
  })

  it("rejects dangling symlinks instead of treating them as new files", () => {
    fs.symlinkSync(path.join(outside, "missing.txt"), path.join(root, "file.txt"))
    expect(() => resolveWithinRoot(root, "file.txt")).toThrow()
  })

  it("supports symlinks contained in the configured root", () => {
    fs.mkdirSync(path.join(root, "data"))
    fs.symlinkSync(path.join(root, "data"), path.join(root, "alias"), "junction")
    expect(resolveWithinRoot(root, "alias/new.txt")).toBe(path.join(root, "data/new.txt"))
  })

  it("supports an operator-configured root symlink", () => {
    const alias = path.join(workspace, "configured-root")
    fs.symlinkSync(root, alias, "junction")
    expect(resolveWithinRoot(alias, "new.txt")).toBe(path.join(root, "new.txt"))
  })

  it("supports a root that has not been created", () => {
    expect(resolveWithinRoot(path.join(root, "future"), "file.txt")).toBe(path.join(root, "future/file.txt"))
  })

  it("does not accept a sibling with the same name prefix", () => {
    expect(() => assertWithinRoot(root, path.join(outside, "secret.txt"))).toThrow(/escapes/i)
  })

  it("propagates non-directory errors instead of inventing an accessible path", () => {
    fs.writeFileSync(path.join(root, "file.txt"), "data")
    expect(() => resolveWithinRoot(root, "file.txt/child.txt")).toThrow()
  })
})
