# Product completion evidence

Updated: 2026-10-06. This is a scope and verification ledger, not a declaration of production readiness. The approved implementation plan is `thoughts/shared/plans/2026-10-04-product-completion.md`.

**States:** `Verified slice` means only the explicitly named assertion passed; `Repair required` means source confirms a defect; `Unverified` means an implementation exists but the complete journey has not been demonstrated; `Missing` means the advertised entry point is absent; `External verification pending` requires credentials/infrastructure and authorization. No state silently removes a capability from scope.

## Reproducible evidence

- PostgreSQL 16 and Redis 7 run in the separate `flowmind-integration` Compose project on loopback-only 55321/56379. Existing services are untouched.
- All 22 migrations apply from an empty disposable schema, including durable sessions, MFA, canonical email, bound OAuth/SAML attempts and normalized passkeys/provider confirmation; root `pnpm test:migrations` reports no Prisma schema difference and removes only its own UUID schema. Earlier upgrade/recovery checks used this work's disposable databases only. The narrowly approved historical enum repair and existing-installation precautions are in `packages/db/prisma/migrations/RECOVERY.md`; email maintenance/preflight instructions are in `CANONICAL_EMAIL.md` alongside it. Separate SQL tests verify the email CHECK that Prisma does not model.
- Historical SAML/passkey gate: root commands and E2E TypeScript passed with web 85, API 101 and auth 67 tests. Historical stage counts below are not the current provider snapshot. One pre-existing public-network HTTP test remains skipped; that is not integration evidence.
- Current bounded provider gate: root `pnpm typecheck`, `pnpm lint`, `pnpm test`, full API integration, E2E TypeScript, diff and full browser chain pass (`pty_b13d62dc`, exit 0). Forced uncached root typecheck/lint and `pnpm run test --force` additionally pass: 26/3/15 tasks, API 246, web 101, LLM router 100, pipeline 124 plus the unchanged skip, MCP 46 and auth 67. The shorthand `pnpm test --force` failed pnpm parsing; its corrected run, not the failed command or a queued test, establishes uncached acceptance.
- Pipeline file containment: 31 boundary tests plus an actual connector read/write symlink denial; pipeline suite 97 passed, one existing skip. This is not protection against concurrent host filesystem replacement or an OS sandbox.
- `pnpm test:integration`: current 245/245 across 13 files against owned PostgreSQL/Redis. The earlier 210 authentication/foundation cases cover real tRPC injection, token/replay/revocation, origin/cookies, MFA, canonical email and migration rollback; 76 OAuth, 50 signed SAML and 29 real ES256 passkey cases include subject/concurrency/session binding and local factors. Reset mail is a spy, not delivery. The added 35 cases cover 15 encrypted-owner credential/adaptor tests, 11 pipeline/media actor paths, four internal inference bridge cases and five real Python-process/loopback/API cases. Actual outbound headers, committed rotation/removal between iterations, API recreation and corrupt/fallback denials are measured with offline upstreams. See the auth/provider contracts for exact limits.
- Current full `pnpm test:e2e`: 40/40 real API/Next.js/Chromium journeys, 21.7 minutes, one worker, zero retries. The existing 32 auth/health journeys plus eight provider cases verify encrypted owned CRUD/rotation/removal/reload, another account, unreadable/setup/source labels, ephemeral draft clearing, failed mutation/status, stale owner responses, cancelled delayed save and explicit provider/model chat selection. Operator UI is an explicit response fixture and chat-send stops before paid inference. Real global/FREE/passkey budgets and journey timeouts remain unchanged. Provider/IdP and virtual authenticator fixtures are not live or physical-device evidence. Reviews: `2026-10-06-saml-passkey-review.md` and `2026-10-06-provider-ui-review.md` under `thoughts/shared/designs/`; not a full product browser suite.
- Separate sanitized/offline Python gate: `python -m pytest tests -q` in `packages/agent-runtime`, 84/84, 28 existing non-failing warnings. Tests strip inherited credential/configuration environment and deny external HTTP. This and the real Python-process bridge fixture establish bounded generation/cleanup/owner dispatch, not uvicorn startup, other ingress or production-runtime readiness.
- Eight actual Pino/isolated Sentry SDK cases verify fixed code/status and absence of echoed secrets/upstream URLs for four adapters times 401/500, completion and stream. Offline envelopes are not configured external Sentry delivery. No live inference, production image, desktop package or public deployment is claimed. See `docs/development/provider-credentials.md` and the completed bounded 3.4 subplan.

## Web routes

Each row corresponds to `apps/web/src/app/<route>/page.tsx`, except the explicitly noted route handler or missing page. API links are router namespaces, not proof of working UI wiring.

| Route | Journey / API dependency | State and remaining acceptance |
| --- | --- | --- |
| `/` | Public product landing | Unverified: truthful claims/links, responsive and keyboard checks |
| `/login` | Registration, login, MFA/SSO; `auth` | Verified slice: canonical email, durable password/TOTP/recovery login, refresh/logout, Google/GitHub callback, signed organization SAML and stored-key passkey login with local fixtures. Live IdP/physical-device/cross-browser checks remain |
| `/forgot-password` | Reset request; `auth`, SMTP | Unverified: enumeration-safe response, actual mail sink delivery, failure feedback |
| `/reset-password` | Reset completion; `auth` | Verified slice: API expiry/one-use reset/session invalidation. Public layout and real mail/browser journey remain |
| `/auth/callback/[provider]` | OAuth completion | Verified slice: one-use browser-bound state/PKCE, verified profile, local MFA, stripped query and internal return path. Live provider redirects/consent remain unverified; old `/auth/callback` is no longer advertised |
| `/auth/saml/callback` | Cookie-bound organization handoff | Verified slice: signed response/assertion, one-use durable handoff, no email merge, stable identity, local MFA and malformed-query/repeated-fragment stripping without completion. Live IdP and shared public-layout checks remain |
| `/home` | Dashboard and recent activity | Unverified: real aggregates, refresh, empty/error/loading and entitlement states |
| `/chat` | Sessions/history/stream/tools/files; `chat`, `toolsV2`, `files`, models | Verified slice: explicit provider/model selection, local-only default and fresh owner credential dispatch with terminal inference failure. Repair required: history, quick run acknowledgment, true cancellation, attachments, tenant cache, failure recovery |
| `/agents` | Agent configuration/lifecycle; `agents` | Verified slice: API CRUD/isolation only. UI and runtime execution still unverified |
| `/frameworks` | Framework discovery/configuration | Unverified: executable configuration versus metadata, no false deployment |
| `/frameworks/[id]` | Framework detail/start/use | Unverified: persisted configuration, real runtime result and setup failures |
| `/pipelines` | Workflow list/create/import; `pipeline` | Verified slice: API create persists/isolation only. UI/import/list/delete remain |
| `/pipelines/[id]` | Graph edit/save/version/run/log/approve/resume | Repair required: consistent run coordinator, graph snapshot/checkpoint, builder/executor contracts |
| `/jobs` | Schedule CRUD/toggle/history; `jobs` | Repair required: complete cron/timezone calculation, shared runner, overlap protection |
| `/models` | Discover/configure/pull/delete; `models`, `toolsV2` | Verified slice: typed owner status, encrypted personal key configuration/rotation/removal, source/support labels, stale-result and draft clearing. Saved is not verified. Admin local-model controls and full pull/delete/runtime configuration acceptance remain |
| `/knowledge` | Upload/index/search/retry/delete; `knowledge`, runtime | Repair required: content validation, metadata/vector consistency, counters, awaited cleanup |
| `/context` | Context sessions/search/memory; `context` | Unverified: tenant visibility, persistence and coherence with Knowledge/Chat |
| `/marketplace` | Catalog search/filter/publish/install; `marketplace`, `skills` | Unverified: preserve unified catalog; verify private/paid/reference payload boundaries |
| `/marketplace/[id]` | Details/reviews/install/clone/run | Unverified: source-aware identity and an installed asset that actually executes |
| `/templates` | Template discovery/instantiate | Unverified: executable graph payload and save/run, no catalog filler |
| `/tools` | Tool discovery/configuration/execute; `tools` | Unverified: tenant permissions, real result, credential and connector errors |
| `/tools-v2` | Tools/sessions/permissions/snapshots; `toolsV2` | Repair required: ownerless caller sessions, unenforced rules/process-local approval, process-cwd snapshots/LSP and host execution. [3.5 audit/subplan](../../thoughts/shared/designs/2026-10-06-workspace-sandbox-audit.md); implementation approval pending |
| `/mcp` | Server/token/connect/tool invocation; `mcp` | Repair required: generic routing ignores actor; builtin code/files/Git and stdio execute on host, and database fallback uses operator application connection. Configuration/lifecycle acceptance also remains |
| `/runtimes` | Registry/health/dispatch; `runtime` | Repair required: authenticated visibility, persistent registration, truthful dispatch result |
| `/files` | Workspace tree/read/delete; `files` | Repair required: canonical tenant containment, symlinks, bounds, surfaced I/O errors |
| `/settings` | Profile/security/keys/billing/export/deletion; `settings`, `auth`, `billing` | Verified slice: password-reauthenticated and bound Google/GitHub-only MFA/passkey enrollment/removal, one-use recovery, provider linking, same-owner legacy recovery, owner-only SAML configuration and independently password-proven member linking with atomic session replacement. Provider confirmation does not guarantee fresh provider credentials; passwordless additional SAML linking is unsupported. Login-session UI, full export, dependency-aware deletion and return URLs still require repair |
| `/workspace` | Workspace/members/active org; `console` | Repair required: server-owned entitlements, atomic membership/selection, last-owner rules |
| `/governance` | Roles/policy/audit/usage; `console`, `settings` | Unverified: real enforced policy and audited actions, no display-only RBAC |
| `/host-connect` | Groups/client pairing/proposals; `host` | Repair required: network policy, revocation, role escalation and transactional conflict checks |
| `/system` | Service/runtime/system management; `system` | Unverified: administrator boundaries and actual health/results |
| `/processes` | Active work/process control | Unverified: source-of-truth status, scoped cancellation and restart behavior |
| `/docs` | Product/setup documentation | Unverified: instructions match executed installation and exposed behavior |
| `/install` | Installation guidance/downloads | Unverified: working assets and reproducible commands without modifying the development host |
| `/install.sh` | Shell installer route handler | Repair required: currently returns a successful placeholder shell script |
| `/settings/billing` | Billing return destination | Missing: current billing development redirect points here; use a real destination |

All UI rows also require mobile/tablet/desktop, long-content overflow, light/dark contrast, keyboard/focus, reduced motion, loading/empty/error/retry and reload persistence checks. Shared shell/query fixes are plan phase 7, not evidence that every page is already complete.

## API router coverage

Source of truth: `apps/api/src/routers/index.ts` and the corresponding router file. Every registered namespace is represented below. Passing slices do not certify the entire router.

| Namespace | Required acceptance / known gap | Plan |
| --- | --- | --- |
| `auth` | Purpose-bound tokens, rotation/replay/revocation, login/MFA/OAuth/SAML/passkeys/password lifecycle | 3.1–3.3 |
| `chat` | Owned sessions, history, idempotent message/run, incremental ordered events, cancellation and attachments | 4.1–4.3 |
| `pipeline` | Validated owned graphs, versions, unified dispatch/resume/batch/nesting, persisted logs and legal statuses | 5.1–5.4 |
| `marketplace` | Catalog provenance, publish/version/install, paid/private payload and ownership boundaries | 6.1 |
| `system` | Authorized host controls and measured health without fake success | 6.4 |
| `billing` | Configured checkout/portal, valid return URLs, signed idempotent events and effective entitlements | 3.7, 6.3 |
| `settings` | Profile/preferences/security, full data export, deliberate account deletion/retention | 6.2 |
| `models` | Verified owner credential source/support metadata and strict provider routing; live inference, admin model mutation and pull/delete stream semantics remain | 3.4 complete; 3.6, 4.6 |
| `jobs` | Owned schedule CRUD, complete cron/timezone computation, safe claims and shared run status | 5.1, 5.3 |
| `tools` | Validated arguments, real connector behavior, single-use scoped consent | 3.5, 6.4 |
| `mcp` | Repair owner-qualified routing/native transport/builtin file-code-Git confinement and operator DB fallback; owned server/token configuration, durable lifecycle and real list/call/error behavior remain | 3.5, 6.4 |
| `files` | Canonical per-user paths, symlinks, sensitive files/size bounds and actual failure states | 3.5, 4.2 |
| `knowledge` | Nonempty valid content, coherent indexing/search/deletion, tenant vectors, honest fallback | 4.4–4.5 |
| `agents` | Configuration CRUD verified in a small real-DB slice; runtime execution/lifecycle remain unverified | 5.5 |
| `toolsV2` | Verified protected encrypted owner key CRUD/status; session ownership, permission enforcement and snapshots/LSP/sandbox containment still require repair | 3.4 complete; 3.5, 6.4 |
| `console` | Atomic workspace membership, active org, server-owned tier, last-owner/role rules | 3.6, 6.2 |
| `notifications` | Owned read state and real SMTP delivery or explicit failure, not fictitious queuing | 6.3 |
| `webhooks` | Signed/secret-verified ingress, tenant routing, replay control, real outbound delivery | 4.5, 5.1, 5.5 |
| `context` | Tenant/session/group scope, persistence, search and delete consistency | 3.5, 4.4 |
| `skills` | Engine-level owner guard and bounded copied-data execution; manifest/version validation, persisted accounting/install/review | 3.5, 6.1 |
| `runtime` | Small admin-denial slice verified; public topology disclosure and persistence need repair | 3.6, 6.4 |
| `host` | Verified host policy, group/client ownership, request-time revocation, CAS proposal merge | 3.6, 6.4 |

## Other backend and runtime entry points

| Entry point | State / required verification |
| --- | --- |
| Fastify `/health`, `/metrics` | Verified slice: public health response; metrics require the internal credential. Full dependency readiness and recovery remain |
| POST `/auth/saml/acs`, GET `/auth/saml/metadata/:orgId` | Verified slice: bounded form-only ACS stages encrypted assertions without authentication, then redirects to a cookie-bound callback; public SP metadata does not expose the IdP certificate/configuration. Local signed fixtures, not live IdP interoperability |
| POST `/api/internal/llm/complete`, `/api/internal/llm/stream` | Verified slice: service authorization before parsing, existing trusted actor, strict bounded target/messages/tools, fresh owner resolution, secret-safe complete/events and disconnect cleanup. Python receives content/events, not keys. Protected deployed transport and compromised-service impersonation limits remain |
| `/api/chat/stream/:sessionId` | Repair required: access-token purpose/revocation, ownership, run-scoped replay and expiry |
| `/api/pipeline/stream/:runId` | Repair required: same identity contract, owned/group scope, terminal events and reconnect |
| `/api/internal/create-pipeline` | Unverified: deny by default, validated internal identities/arguments and owned pipeline context |
| POST `/api/internal/execute-tool` | Repair required: current service-authenticated handler supplies ownerless raw tool execution/no-op consent. Requires auth before parse, trusted actor/session/workspace, current scoped policy and verified native runner; 3.5 plan awaits approval |
| WhatsApp verification and channel gateway HTTP routes | Unverified with real channel; validate signatures and outbound failure without unauthorized delivery |
| Python `/health` | Unverified: runtime startup/dependency health, no inference implied by liveness |
| Python `/models`, `/models/providers`, `/models/search` | Unverified: authenticated metadata and actual provider availability |
| Python `/models/pull`, `/models/pull/status` | Unverified: authenticated mutation, persisted/properly surfaced progress and errors |
| Python `/knowledge/index`, `/knowledge/search`, `/knowledge/delete` | Repair required: internal auth, tenant-vector contracts, persistence and honest embedding failure |
| Python `/llm/generate`, `/chat/stream`, `/chat/send` | Verified chat slice: service-authenticated frozen owner/target context, fresh API-only cloud generations, no global cloud keys or fallback tool execution after inference failure, resource cleanup. Other ingress, history/cancellation, startup and full bounded runtime behavior remain |
| Python `/webhook/ingest`, `/webhook/verify` | Repair required: public gateway versus internal runtime authentication boundary |

## CLI and desktop

CLI source: `apps/cli/src/index.ts`, `commands/`, `store/`. All commands below remain in scope, not just `pipeline run`.

| Surface | State / acceptance |
| --- | --- |
| `agent list/create/delete/toggle/show` | Repair required: default store contains fabricated agents/status/usage; connect real owned API records |
| `model list/configure/show` | Repair required: local configuration currently marks a key configured without storing/validating it; use actual secure provider contracts |
| `pipeline list/create/delete/run` | Repair required: local metadata and delayed simulated run success; execute and observe real owned workflows |
| `mcp list/add/remove` | Unverified: real server configuration/connectivity rather than default fake connected server |
| `context sessions` | Repair required: default store fabricates an active session; query authenticated real data |
| `governance audit/rbac` | Unverified: actual scoped audit/policy, no static claims presented as enforcement |
| `chat start/sessions/delete` | Unverified: authentication, model routing, durable history/cancel/error and protected local state |
| `skill create/list/install/publish/run/update/remove` | Unverified: payload/version identity, secure API and real sandbox results |
| `interactive` / `i` / `shell`, `help` | Unverified: same contracts/error exit codes, no hidden mutation of the host user's state in tests |
| CLI login/config/session management | Missing authenticated management contract in current main command registry; required by real API integration |
| Desktop development startup | Repair required: source uses wrong API/runtime paths and `PORT` instead of `API_PORT`; wait for actual readiness |
| Desktop packaged startup | Repair required: only web starts; bundle/service/resource paths and dependencies need reproducible verification |
| Desktop IPC/external URLs/navigation | Unverified: safe URL scheme/origin allowlist, no arbitrary shell/host privileges, context isolation preserved |
| Desktop release artifacts | Unverified: Linux disposable build/start first; macOS/Windows signing/installation need their platforms and credentials |

## Blueprint promises and external verification

`FlowMind_Master_Blueprint.txt`, `FlowMind_Enhanced_Blueprint_v2.txt` and product docs describe a larger platform than the passing tests establish. These promises are not accepted merely because a label or a static catalog entry exists.

| Promise / dependency | Current evidence and required disposition |
| --- | --- |
| 120+ workflow nodes | Not established. Inventory real schemas/runners and execute representative success/failure cases; unsupported code-language runner currently emits a simulated result and needs honest execution or explicit unsupported rejection |
| 100+ templates | Not established. Count only meaningful executable, validated graphs; do not add duplicates/placeholders to meet a number |
| Multi-provider AI and local inference | Verified bounded owner isolation across JS/Python/chat/pipeline/cron/media, actual offline adapter headers and rotation/removal, public-only registry, strict targets and keyless local separation. No live key/model/billing/protocol/media or full local lifecycle acceptance |
| Autonomous agents and framework orchestration | Persisted configuration/liveness is not proof of task execution or deployment; verify runtime task/result lifecycle |
| RAG/context memory | Unit tests are not durable semantic-search evidence; real vector/embedding path and deletion/restart checks pending |
| Paid marketplace and subscriptions | External verification pending: authorized Stripe test setup/signatures/idempotency; no real charge or purchase authorized |
| OAuth/SAML/passkeys/MFA | Password/TOTP/recovery, OAuth login/linking/recovery, bound provider-only MFA/passkeys, signed SAML and stored-key passkey slices verified with local HTTP/cryptographic/browser fixtures under the accepted provider-session assurance policy; bounded four-layer review complete. Live provider/IdP, physical-device and cross-browser verification remain pending |
| Email and messaging integrations | Use a local SMTP sink and signed test fixtures first. External recipient delivery requires explicit authorization and credentials |
| Enterprise/multi-tenant governance | Selected ownership denials pass, not full role/revocation/quotas/audit isolation; remaining phase-3 checks required |
| Multi-host runtime/plugins/tools | No assumption that user consent equals sandboxing; verify trusted network/privilege boundaries and durable ownership |
| Production operations | Full build, image startup, migration deployment, restart/recovery, backup/restore and CI runtime/browser gates pending |

Each completed vertical slice must replace the relevant state with its exact test/command, assertions, environment and remaining blockers. Do not promote this matrix to “complete” while rows are missing, unverified or blocked.
