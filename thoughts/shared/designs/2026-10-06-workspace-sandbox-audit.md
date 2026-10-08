# Tenant workspace and execution-boundary audit

Date: 2026-10-06. Read-only investigation in the isolated product-completion
worktree under the approved Task-unavailable exception. This is source evidence
and a feasibility report, not an independent review, an exploitation report or
verified sandbox execution. No tenant data or unrelated infrastructure was used.

## Scope

Parent task 3.5 includes files, tools, tool sessions, permissions, snapshots,
language servers, pipeline filesystem operations, native MCP execution and the
Python tool bridge. Credential isolation completed in 3.4 does not isolate these
capabilities. General connection lifecycle, paid entitlements, network policy,
chat persistence and attachment upload remain their named master-plan tasks.

## Source-confirmed release blockers

| Boundary | Source | Finding |
| --- | --- | --- |
| Files API | `apps/api/src/routers/files.ts:8–60,66–116` | Owner directories are created under a shared base, but containment is lexical, `stat` follows links, reads are unbounded and tree errors become empty results. The basename-only sensitive-file check does not protect parent components. |
| Tool context | `packages/tool-system/src/types.ts:3–12`; `tools/{read,write,edit,apply_patch,bash,glob,grep}.ts` | Context has no trusted workspace/owner capability. Files resolve against host paths/cwd; bash executes host shell and grep/glob interpolate shell commands. Write/edit can read before consent. Patch application does not reliably parse/preflight all hunks. |
| Tool sessions and approval | `apps/api/src/routers/tools-v2.ts:28–78,113–217` | Session state is keyed only by caller-supplied ID. Generated IDs are not returned. Approval scans process-local grants by argument JSON rather than consuming an explicit owner/session-bound token. Stored permission rules are not used by evaluation/execution. |
| Agent/internal tools | `apps/api/src/services/ChatService.ts:19–49`; `apps/api/src/index.ts:429–468`; `packages/agent-runtime/src/orchestrator.py:297–310` | Chat/internal execution supplies no-op permission callbacks and no workspace; Python sends only tool ID/arguments. An internal service token is not filesystem isolation or a tool-session owner proof. |
| Snapshots | `packages/snapshot/src/index.ts:24–112`; `tools-v2.ts:74–78,259–292` | API snapshots target process cwd, store hashes rather than original bytes, invoke host Git and can return success after failures. Existing mocked tests do not prove restoration. Never run this implementation against the dirty product worktree. |
| LSP | `packages/lsp/src/index.ts`; `tools-v2.ts:219–255` | Caller paths and ancestor-root discovery are not owner-scoped. Language servers start on the host, inherit its environment and are globally pooled. Protocol timeouts, byte bounds and returned-URI ownership require repair. |
| Todos/output | `packages/tool-system/src/tools/todo.ts`; `packages/tool-system/src/truncation.ts` | Todos are a global list; truncated output is stored under process cwd with process-local IDs, not an owner/session reference. |
| Pipeline files | `packages/pipeline-engine/src/runners.ts:554–600,637–683`; `src/file-root.ts`; API pipeline/cron context builders | SQLite and file nodes use one configured process root. The previous realpath repair remains useful containment evidence, but is not descriptor-bound and does not carry the initiating owner's workspace. |
| MCP builtin files/code/Git | `packages/mcp-executor/src/index.ts:563–584,613–660,717–723` | Files/audio accept host paths; code runs host Python/bash/Node despite its Docker description; Git commands accept host repositories. Consent or executable allowlisting does not make this safe. |
| MCP stdio | `packages/mcp-executor/src/mcp-client.ts:204–212`; `src/security.ts` | Executable allowlisting permits host process execution, inherits the transport environment and exposes inherited stderr. A permitted `node`/`python` executable can still execute arbitrary caller arguments. |
| MCP external routing | `packages/mcp-executor/src/index.ts:261–280,831–857`; `apps/api/src/services/mcp-client.ts`; `routers/mcp.ts:309–359` | Generic tool-name routing is global and `executeExternalTool` ignores `_userId`. Explicit per-server API calls check ownership, but the generic executor does not. Identical names can select another owner's registered server. |
| Operator database access | `packages/mcp-executor/src/index.ts:677–695`; `packages/pipeline-engine/src/runners.ts:370–418` | Generic tenant queries use the application's `DATABASE_URL`. Read-only SQL is not row-level tenant authorization; MCP `connectionId` does not select an owned connection. This privileged fallback must be denied, not certified by SQL-parser tests. |
| Skill/plugin dispatch | `packages/skill-engine/src/index.ts`; `packages/pipeline-engine/src/runners.ts:970–1005`; `packages/plugin-engine/src/index.ts` | SkillEngine execution lacks an owner guard; pipeline skill dispatch uses `system`. Existing copied-data isolated-vm tests are useful, but neither owner proof nor OS isolation. Installed native plugin callbacks retain host privileges. |
| Pure-code resource boundary | `packages/pipeline-engine/src/code-sandbox.ts:44–67,69–99` | The copied-data/no-filesystem profile is worth preserving, but host console collection has no byte/count cap, returned data needs a separate bound and isolate/context setup occurs before the cleanup try. Existing CPU/isolate-memory tests do not establish these host-resource bounds. |

These findings are source-confirmed; no unauthorized file read, database query,
native plugin execution or other tenant's MCP invocation was attempted.

## Actual local feasibility evidence

- `bwrap` and `unshare` binaries exist. The previously executed harmless
  `bwrap --unshare-all --die-with-parent --new-session --clearenv` probe with
  read-only runtime mounts and `/usr/bin/true` failed with
  `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`.
  Binary presence therefore does not establish a usable sandbox here. Do not
  remove network isolation, relax host namespaces or change kernel permissions.
- Read-only `docker version` succeeds: client/server Engine 29.8.0, API 1.56.
  `docker info` reports default AppArmor, builtin seccomp, cgroup namespaces and
  cgroup v2. It does not report rootless operation. Docker access is a trusted
  backend/host privilege, never a tenant capability.
- Existing images belong to other application/integration work; there is no
  verified dedicated tool-worker image. No image was built/pulled and no sandbox
  container was created during this investigation.
- Installed `docker run --help` confirms the intended controls are available:
  non-root UID/GID, `--network none`, `--read-only`, capability removal,
  security options, memory/CPU/PID limits, bounded tmpfs and `--pull never`.
  Help text and daemon health are not proof that these controls are enforced.

## Proposed containment strategy, not yet approved or verified

Use a backend-only owner workspace capability and one execution service. Keep
host filesystem operations descriptor-confined; validate and authorize before
opening content. Native shell/code, stdio MCP and language servers run only in
a dedicated hardened worker. Stage bounded, authorized files into size-limited
scratch storage instead of giving arbitrary code a writable host bind mount.
Treat every returned path/content/change as untrusted; validate permissions and
budgets before explicit persisted writeback. No API environment, secrets,
Docker socket, repository, other owner or private snapshot store enters a worker.

A fixed image ID and real adversarial execution/cleanup tests are mandatory.
Unsupported filesystem primitives, missing images, unavailable Docker or failed
containment must produce explicit unavailable failures, never a host fallback.
This scratch/writeback design also bounds disk growth; memory limits alone do
not prevent a writable host bind mount from exhausting the host filesystem.

The implementation subplan requires user approval before new application code,
schema changes, images or containers. Existing user workspaces are not silently
moved, deleted or imported. All implementation fixtures must use owned temporary
roots and the existing disposable PostgreSQL/Redis stack.
