---
status: in-progress
phase: 2
updated: 2026-10-08
---

# Canonical Tenant Workspaces and Verified Tool Execution

## Goal
Make every tenant file/tool/session/snapshot/LSP and native-execution boundary derive an authenticated workspace, enforce bounded permissions and fail closed outside verified confinement, with real two-owner, restart and adversarial evidence.

## Context & Decisions

Research is direct under the user-approved Task-unavailable workflow exception.
References below identify inspected source and actual probes; no delegation or
independent review is invented. The entire approved product plan remains in scope.

| Decision | Rationale | Source |
| --- | --- | --- |
| Introduce one backend-only workspace capability, not another frontend filesystem helper | Current ToolContext/ExecutionContext lack owner/workspace guarantees; frontend shared types must not import Node filesystem code | [Source audit](../designs/2026-10-06-workspace-sandbox-audit.md), tool context and pipeline files; `packages/shared/src/workspace.ts` |
| Route all dispatch through an owner-bound execution service | Raw registry execution and no-op permissions bypass policy in chat/internal/MCP paths | Audit, sessions/agent/internal/MCP boundaries; `apps/api/src/{index.ts,services/ChatService.ts,routers/tools-v2.ts}` |
| Use a dedicated hardened Docker worker for native code/processes, never host fallback | The actual unshare-all bubblewrap probe fails; available Docker controls require real verification | Audit, actual feasibility evidence and installed CLI help |
| Stage authorized files into bounded scratch and validate writeback rather than expose a writable host directory | A host bind mount plus memory limits does not bound tenant disk/inode growth; scratch also keeps private state and other owners out | Audit, proposed containment strategy; current unbounded tools/code paths |
| Replace host Git snapshots with persisted original bytes and a private manifest/journal | Current snapshots cannot restore original bytes and may modify the product repo | Audit, snapshot finding; `packages/snapshot/src/index.ts`; existing mocked snapshot tests |
| Add dedicated durable tool-session and permission-policy records; use atomic short-lived Redis grants/leases | Existing tool IDs are caller-selected/process-local; overloading chat history would change another product contract | `packages/db/prisma/schema.prisma:543–580`; `tools-v2.ts:28–78,113–217`; approved master tasks 2.2/3.5 |
| Deny operator database/global native-plugin capability to ordinary tenant dispatch | Read-only SQL and admin installation do not establish tenant authorization or OS isolation | Audit, operator database and skill/plugin findings |
| Retain existing copied-data isolated-vm behavior where it supplies no host I/O | Preserve previous security work instead of replacing safe pure execution with host privilege | `packages/skill-engine/src/index.ts`; `packages/pipeline-engine/src/code-sandbox.ts`; their existing security tests |
| Keep real attachment upload, shared-org authorization, business quotas and deployment certification in their named later tasks | Isolation primitives are needed now, but a reference is not an uploaded file, paid entitlement or production sandbox deployment | Master tasks 3.6–3.7, 4.2, 6.4 and 8.1–8.4 |

## Phase 1: Source audit and approval [COMPLETE]

- [x] 1.1 Trace files, tool context/registry, session/grant/policy paths, snapshots, LSP, pipeline file/code/skill paths, MCP builtins/stdio/routing and Python tool dispatch; save the source-cited audit.
- [x] 1.2 Record actual bubblewrap failure and read-only Docker availability/security/CLI findings without creating a sandbox or claiming isolation.
- [x] 1.3 Obtain approval for this subplan, additive schema changes and dedicated disposable worker image/container verification; preserve the direct-work/no-automatic-commit exception. User approved `Approve implementation (Recommended)` on 2026-10-06; production data, paid calls, unrelated services and commits remain excluded.

## Phase 2: Confinement foundation and proof [IN PROGRESS]

- [x] 2.1 Add `packages/workspace/` with strict server-only `TenantWorkspace`/relative-file references, safe typed errors and bounded async filesystem operations. Parse once at the API boundary; owner comes from authentication, never browser paths, owner IDs or configurable roots. Keep Node exports out of frontend `@flowmind/shared` consumers. Added 15 unit tests; root typecheck/lint/test includes the new package.
- [x] 2.2 Resolve operator-configured roots to server-managed owner directories. Retain existing safe per-user layout when it can be verified; reject unsafe legacy roots with an explicit preflight/migration report, never silent data movement or an empty-success fallback. Added mode/symlink/realpath preflight and missing-root provisioning; consumer migration remains a later wiring task.
- [x] 2.3 Implement descriptor-anchored Linux directory traversal with no-follow opens, regular-file/link checks and bounded operations; reject symlinks, cross-owner hard links, devices/FIFOs, traversal, Windows drive/UNC/device/ADS aliases, controls and overlong components. Preserve the existing 31 portable-containment assertions. Unsupported confinement primitives fail unavailable rather than revert to check-then-open string paths. Added Linux `/proc/self/fd` directory handles, `O_NOFOLLOW`/`O_DIRECTORY`, atomic temporary-file writeback and 18 real filesystem tests covering links/hard links.
- [x] 2.4 Prove read/create/edit/delete and parent-replacement containment on real temporary files, including concurrent symlink swaps and hard links to another fixture owner. Do not proceed with an adapter that cannot pass these cases; a material confinement mismatch requires a revised approved plan. Added a 19th real filesystem test that races reads/writes against repeated owner-parent replacement with an outside-owner symlink and verifies outside content is unchanged.
- [x] 2.5 Add a dedicated worker image/runner under `infra/sandbox/` and backend adapter. Pin the public base/dependencies and executed local image ID; support explicitly installed runtimes only. No reuse of application images, Nexus resources, user volumes or production environment. Build/public dependency downloads are preparation, not tenant-triggered installation; dispatch uses `--pull never`. Added the Python-only worker, protocol, hardened Docker argv/profile validation and fail-closed cleanup. Built the worker from the official `python:3.12-slim-bookworm@sha256:2ed6491b93cd49272ee6de2b5a38440c3448360322c089fc23e370722d74179d` base; resulting local image ID is `sha256:e9e359df1748a51285ed1ff5e94c299e8467b747b444d974d642e9d77464d5c4`. No application image, Nexus resource, user volume or production environment was used.
- [ ] **2.6 Execute a real containment probe using fixed argv, non-root UID/GID, no network, read-only root, all capabilities dropped, no-new-privileges, default seccomp/AppArmor, private namespaces, init/reaping, bounded memory/CPU/PIDs/tmpfs and strict input/output/deadlines. No host bind mount/socket/env/secrets enter arbitrary code. Inspect actual container configuration and adversarial behavior; Docker health alone is insufficient.** ← BLOCKED BY HOST RUNTIME
- [ ] **2.7 Stage only currently authorized bounded files into scratch. Validate every untrusted changed-file/delete/result reference against owner, session, declared permission scope and budgets before writeback. A failed/cancelled scratch run never implies persisted changes; use explicit committed/failed outcomes. Bound file count/bytes and cleanup all owned processes/containers even on timeout, disconnect and malformed output.** ← BOUNDED SOURCE SLICE IMPLEMENTED ONLY; DURABLE WORKER/CONSUMER INTEGRATION PENDING

## Phase 3: Durable context, permissions and approvals [PENDING]

- [ ] 3.1 Add reviewed forward Prisma models/migration for `ToolSession` and versioned per-owner `ToolPermissionPolicy`, separate from chat sessions. Use server-generated IDs and bounded message/todo/output metadata. Reuse owned storage primitives for private snapshot bytes/manifests; no tenant worker can read this store. Replay all migrations on a new owned schema and verify zero drift before consumer wiring. **Partial schema slice complete:** `ToolSession`/`ToolPermissionPolicy` are present with server-owned IDs and the fresh 23-migration replay reports no difference; durable session-engine message/output state and private snapshot storage remain pending.
- [ ] 3.2 Add `apps/api/src/services/tool-execution.ts` and workspace resolution. Build a trusted actor/session/workspace capability for standalone tools, existing owned chat sessions and authorized pipeline runs. Reject foreign, unknown or retired tool-session IDs instead of creating state for caller-selected IDs; return generated session/execution IDs to clients. **Partial source slice complete:** the common service now provides authenticated owner/session lookup, server-generated sessions, owner-matching workspace capabilities and Tools-v2/JavaScript `ChatService` routing; pipeline and remaining consumer wiring remain pending.
- [ ] 3.3 Apply a non-overridable server ceiling, current durable owner rules and explicit scoped consent before any read, write, subprocess or snapshot content access. Evaluate canonical relative paths without host-HOME expansion. Validate rules/actions/counts and use the same evaluation in policy preview and actual execution. **Partial source slice complete:** the common service enforces an allowlisted builtin ceiling and current durable policy denial before dispatch, while scope-bound grants, snapshots and native subprocess authorization remain pending.
- [ ] 3.4 Replace `autoApprove` and grant scanning with an explicit one-use token with a 60-second TTL, bound to owner, authenticated session/version, tool-session/workspace, parsed tool/arguments and permission scope/policy version. Atomically consume through Redis; test altered arguments, owner/session switches, revocation, expiry, replay and concurrent consumption across two API instances. Grants cannot override server denial or unavailable sandbox.
- [ ] 3.5 Serialize workspace mutations with bounded atomic leases and recoverable private write journals. Keep partial/crash outcomes explicit; never report a partially applied patch or restore as success. Expire/release leases on all terminal paths and avoid process-local-only ownership.
- [ ] 3.6 Add bounded owner/session-scoped todos, tool output references, history/summary/token accounting and cleanup. Output DTOs contain relative/opaque references, not host paths. Existing volatile legacy IDs produce an explicit start-new-session state, never access to another owner's state. **Partial source slice complete:** `todowrite` now parses bounded input and persists session state inside the authenticated owner's workspace using a hashed session reference; output references/history/cleanup remain pending.

## Phase 4: Every filesystem and execution consumer [PENDING]

- [ ] 4.1 Repair `packages/tool-system/src/tools/{read,write,edit,apply_patch,glob,grep,bash,todo}.ts` and truncation. Use the trusted workspace service; validate tool arguments, preflight patch parsing/changes, enforce permissions before old-content reads, and remove host shell interpolation from searches. Bash dispatches only to the verified scratch worker. Register tool-system tests in its root-run `test` script. **Partial source slice complete:** `read`, `write`, `edit`, `glob`, and `todo` now require the owner-bound `TenantWorkspace`; `apply_patch`, `grep`, and `bash` fail closed with `CONFINEMENT_UNAVAILABLE` until bounded implementations exist. **CLI slice complete for this boundary:** CLI `read_file`, `write_file`, `list_files`, `search_code`, and `grep_code` now require explicit owner/workspace context and use only `TenantWorkspace`; CLI shell, edit, delete, and glob tools remain unavailable.
- [x] 4.2 Repair `apps/api/src/routers/files.ts`: typed bounded tree/list/read/write/delete, consistent sensitive-component policy, relative references and actionable unavailable/error states. Size-limit reads before loading content; no link-following stat/tree traversal or empty result after I/O failure. The router now uses the authenticated owner-bound workspace helper, and focused API coverage proves owner isolation, traversal/link denial, bounds, hidden/sensitive entry filtering, subtree/depth behavior, unauthenticated rejection and unavailable-root handling.
- [ ] 4.3 Route Tools-v2 and JavaScript `ChatService` tools through the common service. Bind every session read/clear/compact/token operation to current ownership. Enforce backend tool selection and eliminate no-op permission callbacks; unavailable/denied tools must be advertised and fail honestly. **Partial source slice complete:** Tools-v2 and JavaScript `ChatService` dispatch now use `ToolExecutionService`, with one authenticated owner workspace, server-generated ToolSession for ChatService and policy/ceiling denial before dispatch; direct API `updateTodos` also opens the authenticated owner's workspace. Durable session-engine state, full session operation binding, internal/plugin/pipeline/MCP common-service routing and broader availability remain pending.
- [ ] 4.4 Move `/api/internal/execute-tool` into a bounded authenticated plugin with auth before parse, strict existing actor/session/run proof and allowlisted typed tool arguments. Python carries the immutable authenticated actor and trusted session context, not arbitrary owner/workspace/host paths. Deny browser JWT/Origin/ambiguous auth, absent tokens and unmapped public-webhook tool contexts; normalize errors without raw subprocess/path/env leakage. **Current boundary:** the endpoint still directly dispatches the registry with internal-token authentication only and has no verified owner/workspace context; owner-bound tools therefore fail closed rather than falling back to host paths. The bounded authenticated plugin migration remains pending.
- [ ] 4.5 Add owner-bound workspace/files/native-execution callbacks to pipeline `ExecutionContext`/engine options and every API manual/background/single/resume/batch/nested/shared/cron builder. Shared children use the initiating actor; cron reloads current job/owner. `fileIo`, SQLite, native code and skill dispatch cannot use process cwd/global root/`system` identity. Keep pure copied-data isolated-vm behavior and never return simulated language execution as success.
- [ ] 4.6 Route MCP builtin files/search/audio/code/Git through the same bounded service. No raw host file, `/tmp` code runner, repository or operator environment reaches tenant execution. Sandbox Git is confined to a tenant scratch repository and executes only after explicit product-user consent; this does not authorize committing this product worktree. **Partial source slice complete:** builtin file read/write/search use the authenticated `TenantWorkspace`; code execution/lint, local Git diff/commit and audio transcription are advertised unavailable and fail closed. Common-service routing, bounded audio attachment references and tenant-scratch Git remain pending.
- [ ] 4.7 Make MCP external routing/pooling/discovery/calls owner+server-qualified and recheck current database ownership/enabled state before dispatch. Reject ambiguous unqualified tool names. Native stdio uses an injected verified worker transport with bounded messages/stderr/lifecycle, never host executable allowlisting alone. Preserve owner-scoped remote transports and their existing network guards. **Partial source slice complete:** the API resolves `serverId` through the authenticated owner's database record, the executor requires an injected server capability, same-name tools remain server-qualified in `McpToolRouter`, agent closures recheck current ownership/enabled state, and cached connections reject disabled configs. The executor's external path still does not use its `_userId` parameter to perform database ownership checks, so direct callers and agent-tool naming/collision behavior are not a complete owner-qualified routing proof. Stdio remains unavailable; allowlisting and shell-metacharacter checks are admission controls, not isolation.
- [ ] 4.8 Guard skill ownership/explicit authorized references inside SkillEngine as well as routers; remove pipeline `system` bypass. Deny ordinary tenant execution of native admin-plugin callbacks and generic application-`DATABASE_URL` queries. Advertise required owned-connection/plugin setup; later connection/entitlement repair remains in scope and is not replaced with fake output.
- [ ] 4.9 Define bounded server-owned attachment/artifact references using the workspace capability. Reject caller-selected host paths/arbitrary URLs as file-content proof. Do not invent upload/extraction success: real upload/content persistence remains master 4.2.
- [ ] 4.10 Bound existing isolated-vm console collection, copied globals and returned bytes; validate timeout/memory options and guarantee context/isolate cleanup even if setup or copying fails. Retain the no-filesystem/no-module-loader profile and allowlisted public environment, not general host callbacks. Add real console/output exhaustion and setup-failure cleanup cases alongside existing CPU/memory/security tests.

## Phase 5: Real snapshots and isolated language servers [PENDING]

- [ ] 5.1 Replace snapshot host Git/hash-only behavior with captured bounded bytes, relative paths, content hashes and private persisted manifests. Make create/history/diff/revert/restore owner-scoped; preflight permissions and all targets, journal mutations and verify actual restored bytes. Preserve meaningful exported method contracts or return explicit legacy/unavailable errors, never guessed Git state.
- [ ] 5.2 Prove snapshot content/history survive manager/API recreation; test changed/deleted files, missing/foreign IDs, binary/oversize/link paths, concurrent edits, interrupted writeback and retention cleanup. Diff is against captured bytes, not host repository history.
- [ ] 5.3 Refactor `packages/lsp/src/index.ts` to an injected workspace-scoped sandbox transport. Root detection stops at the owner workspace. Keys include owner/workspace generation and language; no host spawn/environment. Use a fixed supported binary manifest and explicit missing-language/setup states.
- [ ] 5.4 Bound LSP UTF-8 framing, pending requests/bytes and returned diagnostics/locations/markdown; add deadlines, process-exit cleanup and cancellation. Validate every opened file and returned URI against the same owner references. Unsupported diagnostics/languages cannot report fabricated success.
- [ ] 5.5 Verify at least one installed language server over a real worker process with two independent owners, actual definition/hover/reference results and unavailable-language/error cases. Close/recreate clients and ensure no stale cross-owner results, processes or host paths remain.

## Phase 6: Truthful UI and integration evidence [PENDING]

- [ ] 6.1 Type the changed `lib/api/{tools,files,mcp}.ts` contracts and Tools-v2/files/MCP controls. Display generated owned session/workspace identity, actual permission/runtime capability and explicit grant confirmation. Use relative path examples; distinguish empty results, denial, missing setup, error and committed success.
- [ ] 6.2 Clear arguments, grants, todos, output/snapshot/LSP results and pending selections on account/session/workspace changes. Guard owner/epoch/generation and policy-version transitions before accepting async results. Preserve existing intentional UI tokens/Lucide patterns; test focus/Escape and safe failure messages.
- [ ] 6.3 Add two-owner real Fastify/tRPC/PostgreSQL/Redis/filesystem tests for every direct/JS/Python/pipeline/cron/MCP boundary, including same-name MCP tools and concurrent approval races. Fixtures observe actual resolved files/processes rather than only mocked constructors. Test no content/process access occurs before authorization.
- [ ] 6.4 Add real-stack browser flows: create/select tool session, scoped read/edit approval, rotate rules, snapshot/change/restore/reload, LSP available/unavailable, account switch with delayed responses and explicit setup failure. Preserve actual auth/rate budgets, one worker and zero retries; no paid inference or external delivery.
- [ ] 6.5 Collect adversarial worker evidence for host/other-owner/env/socket/network denial, UID/capabilities/seccomp/read-only root, disk/inode/PID/memory/output/time limits and cancelled/failed/restarted worker cleanup. Inspect only containers/resources labeled and created by this work. Never prune Docker globally or touch Nexus.

## Phase 7: Review, gates and bounded completion [PENDING]

- [ ] 7.1 Complete direct source reviews under the approved exception for workspace/permission, native runner, consumer wiring, snapshots/LSP and UI. Address definite critical/major findings; verify defense/UI checklists and identify remaining live/deployment limitations. Do not describe a self-review as independent.
- [ ] 7.2 Run sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`; inspect actual new package/test inclusion and use correct uncached root commands if necessary. Run full owned API integration, E2E TypeScript, sanitized Python and full browser suites. Check tracked and untracked diffs. No suppressed assertions, retries or timeout/rate-limit increases.
- [ ] 7.3 Repeat owned fresh migration replay/drift, API restart/durable-session-policy-snapshot checks and real worker confinement/cleanup. Record exact commands/results and any unsupported host/runtime, not just a mocked pass or daemon availability.
- [ ] 7.4 Update workspace/sandbox contracts, E2E instructions, capability matrix, ledger and master task 3.5 with exact bounded evidence. Keep unsupported connections/plugins/uploads and production broker/TLS/deployment acceptance in their named later tasks. No automatic commit/push.

## Initial bounded contracts

- Proposed defaults: API tool body 512 KiB; text file/result 1 MiB; binary read
  8 MiB; relative path 4,096 bytes/component 255/depth 32; tree/search 1,000
  entries/depth eight with bounded traversal time. Limits are byte-based and
  validated as a coherent request/response contract before implementation.
- Worker: 512 MiB memory with no extra swap, one CPU, 64 PIDs, 128 MiB workspace
  tmpfs and 32 MiB temporary tmpfs; normally 30 seconds with an operator ceiling
  of 60. Stage at most 16 MiB/1,000 regular files per run; write back at most
  16 MiB/128 changed or deleted files. Each stdout/stderr/result is at most
  1 MiB; protocol message 1 MiB, pending bytes 2 MiB and requests 128.
  Long-lived LSP/stdio sessions have five-minute idle/30-minute absolute expiry,
  at most two workers per owner and eight globally in the initial profile.
- Initial persistent ceilings: workspace 64 MiB/2,000 files, snapshots 128 MiB/
  32 retained snapshots and expendable output 16 MiB per owner; storage totals
  and concurrent reservations also obey an explicit operator-wide ceiling.
  Check/reserve before committing scratch changes and reconcile after restart.
  Existing oversized legacy content is not deleted: preflight reports it and
  denies additional mutation until explicitly resolved. Expendable output
  expires after seven days; grants after 60 seconds. Retention never silently
  deletes user-authored workspace files or required recovery journals.
- Scratch read/write scopes are canonical relative patterns selected and shown
  in consent, not merely a command string. Stage only allowed reads; recheck
  every changed/deleted path against declared write scope, current rules and
  server ceiling before committing. Unknown scope, secret-component changes,
  stale approval/policy or unbounded output fails without host writeback.
- Native execution is unavailable until the actual configured image/profile
  passes proof. No tenant flags, executable path, host mount, environment,
  network mode, privileged option or runtime image selection can weaken it.
- The Docker daemon/broker is trusted privileged infrastructure. Do not mount
  its socket into workers or expose daemon controls to tenants. Production must
  use a restricted backend/broker deployment; local proof is not production
  kernel-escape certification or a fully deployed broker.
- Rule changes/revocation apply before the next dispatch/writeback. Already
  read data cannot be retracted; abort and deny stale writeback on policy/session
  change. No API service token grants general tenant host privileges.

## Acceptance matrix

| Boundary | Required evidence before bounded completion |
| --- | --- |
| Workspace I/O | Real A/B roots; traversal/link/device/oversize/parent-race denial; blocked components; pre-read policy; no host path output |
| Tool sessions/policies | Server-owned IDs, foreign-read/clear denial, durable restart, request-time versioned rules and bounded state |
| Approvals | Explicit owner/session/tool/args/scope/version binding, one atomic winner across API instances, replay/expiry/revocation denial |
| Native worker | Actual hardened configuration and negative host/env/socket/network tests, bounded disk/process/memory/output/time, complete owned cleanup |
| JS/Python/pipelines/cron | Same initiating actor/workspace/policy at each dispatch; missing/foreign/public-unmapped contexts fail before I/O |
| MCP | Builtin file/code/audio/Git confinement; same-name owner-qualified routing; current server ownership; no host stdio or operator DB fallback |
| Snapshots | Persisted original bytes, actual diff/restore/revert after restart, owner and journal/failure tests; no product-repo Git |
| LSP | Real installed server and owner-scoped results, URI/protocol/time bounds, missing-language states and terminal process cleanup |
| UI | Real grant/session/snapshot operations, two-account delayed-response guards, truthful unavailable/error/committed states |

## Notes

- 2026-10-06: Master 3.4 is verified and documented; only documentation changed
  after its final application gates. All seven final/new provider documents
  pass explicit Git whitespace checks. `git diff --no-index --check` returns 1
  for clean new-file differences, so a naive `&&` chain stops; the explicit
  status-aware loop verified each file with no whitespace diagnostics.
- 2026-10-06: This plan initially requested approval, not sandbox readiness.
  The approved workspace foundation and source-controlled worker/adapter are now
  implemented, but no schema migration, worker image or container has been
  created. Failed primitives/containment or a material design change must be
  reported and reapproved, not silently replaced by weaker isolation.
- 2026-10-06: Direct plan review tightened concrete scratch/writeback/storage/
  protocol/admission limits, explicit read/write consent scope, grant TTL and
  existing isolated-vm host-output/setup cleanup requirements before approval.
  [Review](../designs/2026-10-06-workspace-plan-review.md) is a self-review under
  the approved exception, not an independent implementation approval.
- 2026-10-06: Task 2.4 passed with five repeated package runs and the root
  `pnpm typecheck && pnpm lint && pnpm test && git diff --check` gate. The real
  temporary-fixture race repeatedly swaps an owner parent directory with a
  symlink to a separate outside fixture while reads and writes run; successful
  reads remain owner content and the outside read/edit sentinels remain unchanged.
  The test also verifies create/read/delete after the race. This proves the
  workspace foundation only; no worker, native execution, session or consumer
  isolation is implied.
- 2026-10-06: Added the dedicated Python-only worker protocol, Docker adapter,
  source-controlled worker and package tests for task 2.5. The adapter enforces
  immutable local image IDs, fixed argv, no pull, no host mounts/env/socket,
  non-root execution, dropped capabilities, no-new-privileges, default
  seccomp/AppArmor, private namespaces, bounded resources/tmpfs/ulimits and
  owned cleanup. Package checks passed with 20 Vitest and six Python tests;
  the root gate passed with 17/17 Turbo tasks, including API 246/20 files,
  web 101/7, auth 67, MCP 46, skill-engine 20 and sandbox-runner 20 plus the
  six Python tests. A direct review then added exact ulimit and mount validation
  and fail-closed cleanup handling. At that point no reviewed image was
  present; the later image-preparation note records the approved local build.
  Task 2.6 containment evidence does not exist and native execution remains
  unavailable.
- 2026-10-06: Prepared the approved local worker image from the official
  `python:3.12-slim-bookworm` amd64 manifest digest
  `sha256:2ed6491b93cd49272ee6de2b5a38440c3448360322c089fc23e370722d74179d`.
  The resulting image ID is
  `sha256:e9e359df1748a51285ed1ff5e94c299e8467b747b444d974d642e9d77464d5c4`.
  A real `docker create`/inspect matched the hardened profile and the adapter
  selected the exact image/container and attempted cleanup, but Docker start
   failed in this host with `operation not permitted` for both the required
   init path and a diagnostic no-init path. This is task 2.5 preparation only;
   task 2.6 remains open and native execution remains unavailable until a
   supported runtime passes the actual worker and adversarial probes.
- 2026-10-07: Repeated disposable Docker probes isolated the host/runtime
  blocker to the approved `no-new-privileges=true` setting. The unchanged
  profile fails before worker startup (`exec /sbin/docker-init: operation not
  permitted` with init and `exec /usr/local/bin/python3: operation not
  permitted` without init); a `/bin/true` control with the same settings fails
  too. Removing only that setting makes the control start, but is an
  unapproved profile and cannot be used for execution or proof. Docker reports
  Engine 29.8.0 from snap 3613, containerd 2.3.4, runc 1.5.1, Ubuntu Core 24,
  kernel 7.0.0-34-generic, overlayfs and cgroup v2. The runner now maps this
 recognized start error to `CONFIGURATION_UNAVAILABLE`; task 2.6 remains
 open and native execution remains fail-closed.
- 2026-10-07: Added the bounded task-2.7 source slice in
  `packages/sandbox-runner/src/writeback.ts`. It stages only explicit owner/session
  read references from a `TenantWorkspace`, enforces the shared 128-file/512 KiB
  staged and writeback budgets, revalidates worker paths against the explicit
  write scope and staged byte baselines, detects concurrent workspace changes,
  and returns committed/failed outcomes without treating failed or cancelled
   runs as success. Focused sandbox tests pass (31 Vitest cases and seven Python
   worker cases). This does not complete 2.7: durable tool-session/policy proof,
   mutation leases/journals, API consumer wiring and real-worker execution remain
   pending; task 2.6 remains unavailable on this host.
- 2026-10-07: Completed the direct API files consumer slice for task 4.2. The
  router delegates list/read/write/delete to the authenticated owner-bound
  workspace, preserves bounded public response shapes, rejects blocked path
  components and hidden entries, and maps unavailable or invalid workspace
  states to actionable tRPC errors. Workspace metadata now includes a pre-read
  size guard. Focused coverage passes 21 workspace tests and nine files-router
  tests; the final root typecheck passes 28/28 tasks, root lint passes, and
  `pnpm test -- --concurrency=1` passes 18/18 test tasks. Tool/chat/MCP/pipeline
   consumers, durable sessions/policies, and native containment proof remain
   pending; this does not complete parent 3.5 or the broader workspace plan.
- 2026-10-07: Completed the bounded filesystem-tool dispatch slice for
  `read`, `write`, `edit`, and `glob`. `ToolContext` now carries an optional
  owner/workspace capability, these four tools require a matching
  `TenantWorkspace` and use only its bounded operations, and API Tools-v2 plus
  JS chat open the authenticated owner's workspace before dispatch. Focused
  tool tests pass (7/7), the Tools-v2 suite passes (10/10), the API suite
  passes (256/256 across 21 files), and the root test gate passes (18/18
  tasks). Traversal, absolute-path, symlink and hard-link denial are covered.
  `apply_patch`, `grep`, `bash`, `todo`, CLI filesystem tools, MCP consumers,
  durable tool sessions/policies, and the internal `/api/internal/execute-tool`
   actor/workspace contract remain pending; the internal endpoint intentionally
   fails closed for these filesystem tools because it currently has no verified
   owner context.

- 2026-10-07: Verified and completed the bounded durable Tools-v2 session/policy
  contract. `ToolSessionService` enforces server-owned IDs, owner-scoped lookup,
  expiry materialization, idempotent close and versioned policy updates; the
  router returns the generated session ID and rejects foreign or expired IDs
  before tool dispatch. The web page now forwards the returned ID on later
  normal or approved executions. Focused API tests pass 18/18 across two files,
  the web forwarding contract passes 1/1, fresh replay of all 23 migrations
  reports no difference, and the root 28-task typecheck, 3-task lint and
  18-task test gates all exit 0. This does not claim restart durability for
   the in-process session engine, persisted snapshots, Redis atomic grants,
   common execution-service wiring or native worker containment.
- 2026-10-07: Final separate status/output files record exit 0 for `pnpm
  typecheck` (28/28 tasks, all cached), `pnpm lint` (3/3 tasks, all cached,
  no ESLint warnings/errors), `pnpm test` (18/18 tasks), and `git diff --check`
  (no diagnostics). Focused package runs also exit 0: workspace 21/21,
  tool-system 7/7, sandbox-runner 31/31 Vitest plus 7/7 Python, permission
  16/16, API 264/264 across 22 files, and web 102/102 across 8 files. The
  owned `pnpm --filter @flowmind/db test:migrations` exit is 0 after 23/23
  migrations replay with no Prisma difference.
- 2026-10-07: The files router and the four migrated filesystem tools are the
   verified consumer slices; the bounded writeback source slice is not a worker
   execution proof. `apply_patch`, `grep`, `bash`, `todo`, CLI/MCP/pipeline
     consumers, full common-service routing, leases/journals and broader native
     consumers remain incomplete. Redis-backed approvals now bind owner, active
     session, tool, canonical arguments and the current policy version, but
     workspace/scope/server-ceiling binding, live Redis/multi-instance proof,
     and atomic authorization-to-dispatch remain incomplete. Session-engine and
     snapshot restart durability are also unproven. The approved Docker profile still fails before execution with
    `exec /sbin/docker-init: operation not permitted` and the no-init diagnostic
    `exec /usr/local/bin/python3: operation not permitted`; task 2.6/native
  execution remains incomplete and fail-closed.
- 2026-10-07: Tools-v2 approval grants now use explicit Redis-only one-use
   tokens with a 60-second TTL and atomic `GET`+`DEL` consumption. Approval
   creates or validates an owner-bound durable tool session, records the current
   permission-policy version, and execution rejects session switches, owner or
   argument mismatches, stale policy versions, replay and missing tokens before
   dispatch. Focused API coverage is 15/15, web forwarding is 3/3, and the
   authoritative root typecheck/lint/test sequence plus diff check pass. This
   remains bounded mocked/store-contract evidence; live Redis outage/recovery,
   restart, scope ceiling and cross-instance evidence remain pending.
- 2026-10-07: Added the bounded todo/fail-closed tool slice. `todowrite` now
  parses at the tool boundary, bounds item/content sizes, and stores per-session
  state under the authenticated owner's `TenantWorkspace` using a hashed session
  reference. API Tools-v2 and `updateTodos` provide the owner workspace; the
  direct internal registry endpoint does not, so owner-bound tools fail closed
  there. `apply_patch`, `grep`, and `bash` now reject with
  `CONFINEMENT_UNAVAILABLE` rather than execute host operations. Focused todo,
  unsupported-tool, filesystem-tool, and Tools-v2 tests plus package/API
  typechecks pass. This does not complete 3.6, 4.1, 4.3, 4.4, or the broader
   CLI/MCP/pipeline consumer migration.
 - 2026-10-07: Before the CLI workspace slice, the CLI filesystem, search and
   shell tools returned explicit unavailable results instead of reading/writing
   the process workspace, traversing caller paths, interpolating shell commands
   or spawning `rg`. No verified native worker capability exists, so shell and
   unsupported mutation/search paths remain fail-closed.
 - 2026-10-07: Added the independently testable CLI workspace slice. CLI
   `read_file`, `write_file`, `list_files`, `search_code` and `grep_code` now
   require the explicit owner/workspace context and delegate only to
   `TenantWorkspace`; traversal, absolute host paths, symlinks and hard links
   are denied. CLI shell, edit, delete and glob remain unavailable. Focused CLI
   coverage passes 5/5; CLI and workspace typechecks/tests pass; root
  `pnpm typecheck`, `pnpm lint` and `pnpm test` pass (28/28, 3/3 and 18/18
  tasks). This does not establish CLI authentication, worker integration,
  durable session/policy state, or broader consumer migration.
- 2026-10-07: Re-verified the latest CLI slice with separate final commands.
  Root `pnpm typecheck` exited 0 with 28/28 Turbo tasks (all cached); root
  `pnpm lint` exited 0 with 3/3 tasks (all cached; ESLint reported no
  warnings/errors, with the existing TypeScript-support notice); root
  `pnpm test` exited 0 with 19/19 tasks. Focused
  `pnpm --filter @flowmind/cli test` exited 0 with 1/1 file and 5/5 tests;
  `pnpm --filter @flowmind/cli typecheck` exited 0; and
  `pnpm --filter @flowmind/workspace test` exited 0 with 1/1 file and 21/21
  tests. `git diff --check` exited 0 with no diagnostics. The root test task
  count is 19 in this run, superseding the earlier 18-task record.
- 2026-10-07: Inspected the actual CLI entrypoints. `apps/cli/src/index.ts`
  only registers Commander commands and has no login/token/session-to-owner
  resolution or workspace construction. `interactive`, chat and agent paths
  do not create a `ToolContext`; `createToolContext` is only an exported helper
  used by focused tests. A help probe exposes no auth/workspace command, and a
  direct no-context `read_file` probe returns the expected owner-required
  failure. No authenticated owner/workspace context is available at the CLI
  boundary, so identity must not be inferred from flags, cwd, git config or
  local store state; filesystem/search tools remain fail-closed. `run_bash`,
  `edit_file`, `delete_file` and `glob_files` remain explicitly unavailable
  without the verified worker/mutation/search contracts.
 - 2026-10-07: `apps/cli/package.json` declares the workspace link to
  `@flowmind/workspace` and Vitest, and the existing `pnpm-lock.yaml` importer
  records both links. The lockfile was already part of the wide dirty
   worktree and also contains unrelated auth/SAML and dependency changes; no
  lockfile rewrite or dependency cleanup was performed during this
  verification. Passing checks therefore verify the current installed
  dependency graph, not a clean lockfile history or CLI authentication/native
  deployment. Native execution remains unavailable because the approved
   Docker profile fails before worker startup with `operation not permitted`;
   no unapproved relaxation is an execution substitute.
 - 2026-10-07: Added the MCP bounded routing slice. `flowmind.files.read`,
   `flowmind.files.write` and `flowmind.files.search` require the authenticated
   owner-bound `TenantWorkspace`; `flowmind.code.execute`, `flowmind.code.lint`,
   local Git diff/commit and audio transcription fail closed without a verified
   bounded capability. External MCP execution now requires an explicitly owned
   server capability; same-name tools are qualified by server, agent tool calls
   recheck current ownership/enabled state, and cached connections reject disabled
   configurations. Focused MCP coverage passes 47/47 tests and API MCP workspace
   coverage passes 4/4 tests. This does not complete durable/common-service
   wiring, verified worker stdio, task 2.6 or native execution.
  - 2026-10-07: Final root verification after the MCP routing changes passes:
    `pnpm typecheck` 28/28 tasks, `pnpm lint` 3/3 tasks with no ESLint
    warnings/errors, `pnpm test -- --concurrency=1` 19/19 tasks, and
    `git diff --check` with no diagnostics. The API suite is 269/269 across 23
    files, including the four MCP workspace tests; the MCP executor suite is
    47/47 across five files. The build emitted the existing non-fatal unused
    `ZodFirstPartyTypeKind` warning; no gate failed.
   - 2026-10-07: Re-ran the final MCP checks after the fail-closed database
     change with separate exit-code capture. `pnpm typecheck` exited 0 with
     28/28 tasks; `pnpm lint` exited 0 with 3/3 tasks and no ESLint
     warnings/errors; `pnpm test` exited 0 with 19/19 tasks; and
     `git diff --check` exited 0 with no diagnostics. Focused
     `pnpm --filter @flowmind/mcp-executor test` exited 0 with 5/5 files and
     47/47 tests; its typecheck exited 0. The focused API command exited 0
     with 1/1 file and 4/4 tests. The first focused workspace command exited 1
     because the concurrent replacement test cleanup observed `ENOTEMPTY`
     (20/21 tests passed); the immediate rerun exited 0 with 1/1 file and
     21/21 tests. Root API output is 269/269 tests across 23 files, including
     the four MCP workspace tests. The build emitted the existing non-fatal
     unused `ZodFirstPartyTypeKind` warning.
   - 2026-10-07: The latest executor source confirms
     `flowmind.code.execute`, `flowmind.code.lint`, `flowmind.db.query`, local
     `flowmind.git.diff`/`flowmind.git.commit`, and
     `flowmind.audio.transcribe` all advertise unavailable and reach
     `rejectUnboundedTool` before host execution, host-path reads, operator
     SQL or media dispatch. The db tests fail closed with and without
     `DATABASE_URL`, including a write query; no operator database success is
     possible. Stdio validates its command and then rejects before creating a
     host child process; the API server create/update path rejects stdio as
     unavailable. `flowmind.git.pr` remains a separate external GitHub API
     operation and is not local repository execution evidence.
    - 2026-10-07: External MCP owner/server routing remains incomplete. The
     protected API execute route does look up an explicitly supplied
     `serverId` for the authenticated owner, and same-name router entries are
     server-qualified, but the executor capability is only a server config and
     `executeExternalTool` does not bind or recheck `_userId` itself. Agent
     tool names can still collide across servers, and durable common-service
     owner/session wiring is pending. Stdio has no verified worker transport;
     allowlisting is not sandboxing. Task 2.6 and native execution remain
     blocked by the approved Docker profile's `operation not permitted`
      startup failure.
 - 2026-10-07: Replaced the process-local Tools-v2 approval map with an
   explicit Redis-only one-use grant. Grants have a 60-second TTL, bind the
   authenticated owner, tool ID and argument hash, and consume atomically with
   Redis `GET`+`DEL`; malformed, expired, replayed or mismatched grants fail
   closed, and Redis outages never fall back to process memory. Focused API/web
   tests and the root typecheck/lint/test gate pass. Binding to the authenticated
   tool session, workspace, permission scope and policy version, plus live
    Redis/restart evidence, remains pending under task 3.4.
  - 2026-10-08: Added `apps/api/src/services/tool-execution.ts` as the bounded
    common authorization/dispatch service. It enforces an allowlisted builtin
    ceiling, authenticated owner/session lookup, current durable policy denial
    before dispatch, owner-matching workspace capabilities and fail-closed unknown
    tools. Tools-v2 and JavaScript `ChatService` now route through the service;
    ChatService creates a server-generated ToolSession instead of reusing a chat
    session ID. Direct service coverage is 4/4 and combined Tools-v2/ChatService/
    service coverage is 53/53. Root `pnpm typecheck`, `pnpm lint`, `pnpm test`
    (19/19 tasks; current API 306 and web 104 test cases) and `git diff --check`
    pass. Internal/plugin, pipeline/MCP full routing, durable output/history,
    leases/journals, scope-bound grants, snapshots/LSP, live Redis/restart proof
    and native containment remain pending.
  - 2026-10-08: The disposable API foundation integration rerun passes 5/5
    against the existing loopback PostgreSQL/Redis listeners on 55321/56379.
    `docker ps` is empty; the approved native worker containment blocker and the
    earlier compose bind conflict remain unchanged. No unrelated services were
    stopped or modified.
