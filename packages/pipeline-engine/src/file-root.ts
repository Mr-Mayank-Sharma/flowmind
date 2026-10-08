import fs from "node:fs"
import path from "node:path"

const DEFAULT_ROOT = path.join(process.cwd(), "pipeline-files")

export function configuredFileRoot(rootEnv: string | undefined = process.env.PIPELINE_FILE_ROOT): string {
  return rootEnv && rootEnv.trim() ? path.resolve(rootEnv.trim()) : DEFAULT_ROOT
}

export function resolveWithinRoot(root: string, requestedPath: string): string {
  if (!requestedPath.trim() || requestedPath.includes("\0")) throw new Error("A valid file path is required")
  if (path.posix.isAbsolute(requestedPath) || path.win32.isAbsolute(requestedPath) || /^[a-z]:/i.test(requestedPath)) {
    throw new Error("Absolute or drive-qualified paths are not allowed; use a path relative to the configured file root")
  }
  const portablePath = requestedPath.replace(/\\/g, "/")
  const segments = portablePath.split("/")
  if (portablePath.includes(":") || segments.some((part) => /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(part))) {
    throw new Error("The file path cannot name a device or alternate data stream")
  }
  if (segments.some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) {
    throw new Error("The file path cannot contain trailing dots or spaces")
  }
  return containedPath(root, path.resolve(root, portablePath))
}

export function assertWithinRoot(root: string, absolutePath: string): void {
  containedPath(root, path.resolve(absolutePath))
}

function containedPath(root: string, candidate: string): string {
  assertContained(path.resolve(root), candidate)
  const canonicalRoot = canonicalizeExistingAncestor(path.resolve(root))
  const canonicalCandidate = canonicalizeExistingAncestor(candidate)
  assertContained(canonicalRoot, canonicalCandidate)
  return canonicalCandidate
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(root, candidate)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Path escapes the configured file root")
  }
}

function canonicalizeExistingAncestor(candidate: string): string {
  let ancestor = candidate
  const missing: string[] = []
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) throw new Error("The configured file root is not accessible")
    missing.unshift(path.basename(ancestor))
    ancestor = parent
  }
  const canonical = fs.realpathSync.native(ancestor)
  if (missing.length > 0 && !fs.statSync(canonical).isDirectory()) {
    throw new Error("A file path ancestor is not a directory")
  }
  return path.join(canonical, ...missing)
}
