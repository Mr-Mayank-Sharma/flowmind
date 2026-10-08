# FlowMind product-completion audit

Date: 2026-10-04. Source revision: `c756c25`. Implementation branch: `feature/product-completion`.

## Scope and evidence limits

The requested outcome is a complete, connected product: understand the repository before changes; repair functionality, integrations, persistence, authorization, and UI; verify practical frontend-to-backend-to-frontend flows rather than ship a demo.

This is a repository-wide architectural and risk audit, not a claim that every line or every advertised feature has been tested. Findings below distinguish inspected source from runtime verification and follow-up hypotheses. No application code has been changed during this audit. Existing user changes in the original checkout's `.opencode/package*.json` are untouched.

The September production-readiness design remains useful. Its completed batches must not be reimplemented. Logging and root CI gates also landed after that plan; remaining-work documents are partly stale.

## Architecture and product surface

| Layer | Current implementation | Principal flows |
| --- | --- | --- |
| Web | Next.js 14, React 18, React Flow, Zustand, Tailwind; custom API client plus typed tRPC client | Auth, dashboard, chat, workflows, agents, marketplace, knowledge, models, tools/MCP, jobs, workspace/governance, host connections, system/files/processes |
| API | Fastify 4, tRPC 11, Zod; 23 router namespaces | Authentication, tenancy, provider routing, workflow dispatch, streams, catalog, settings, administration |
| Data | Prisma 5.22/PostgreSQL; Redis transient state; Qdrant vectors; local workspace storage | Users/orgs/groups, credentials, messages, workflow graphs/runs/logs, catalog, documents, billing/usage |
| Execution | TypeScript pipeline/LLM/tool/context/session/runtime packages plus Python FastAPI runtime | DAG execution, agent loops, connectors, embeddings, channels, external frameworks |
| Distribution | CLI, Electron desktop, installer, Docker/Compose, Kubernetes, CI | Local/self-hosted operation, enterprise host/client collaboration |

The blueprints describe substantially broader ambitions (including 120+ nodes and 100+ templates) than verified implemented capabilities. Feature counts and production-readiness claims need a traceable capability inventory, not assumption or generated filler.

## Baseline verification actually performed

Worktree: `/home/mayanksharma/Desktop/flowmind-product-completion`.

- `pnpm install --frozen-lockfile`: passed; Prisma client generated.
- `pnpm typecheck`: passed, 26 tasks.
- `pnpm lint`: passed, 3 tasks.
- `pnpm test`: failed. `packages/pipeline-engine/src/__tests__/connectors.test.ts:158` expects a Windows absolute path to be rejected on Linux; `resolveWithinRoot` uses only host-platform `path.isAbsolute`. Pipeline results: 64 passed, 1 failed, 1 skipped. Other suites were interrupted; no complete aggregate result is claimed.
- Browser flows, production build, migration replay/diff, runtime integration and container builds: not yet executed.

Docker is available in this Linux environment. Existing `nexus-postgres`, `nexus-redis` and `nexus-kafka` containers belong to unrelated work; do not stop, reuse or migrate them. Verification must use separately named disposable services, loopback-only alternative ports and disposable databases.

## Confirmed source findings

### Release-blocking isolation and authentication defects

1. **Provider credentials cross tenant boundaries.** `apps/api/src/routers/tools-v2.ts:348-395` stores per-user encrypted credentials but also writes/loads them into a process-global registry. `apps/api/src/lib/llm-keys.ts` reads that global registry without a user identity. A user's configured key can therefore supply another user's inference. Provider status can also reflect another user's key.
2. **Access and refresh credentials are interchangeable in the API router.** `apps/api/src/routers/auth.ts` signs the same `{userId}` payload for both; `middleware/context.ts:26` and `auth.refresh` do not distinguish purpose. Logout has no backend revocation, and password changes/reset do not revoke existing tokens. The separate `packages/auth` implementation uses `sub`, token types and issuer, exposing an additional contract mismatch with API authentication.
3. **Enabled MFA is not enforced by password login.** The auth router issues ordinary tokens after password verification; its MFA setup/status endpoints do not turn this into a two-factor login. Disable/setup require stronger reauthentication. OAuth accepts a fabricated GitHub fallback email and automatically associates matching emails without demonstrated verified-email handling. `/auth/callback` is missing from web routes despite being the configured redirect.
4. **Tools and filesystem isolation is incomplete.** `tools-v2.ts:62-65` gives every user's snapshot manager `process.cwd()`; LSP endpoints accept arbitrary paths; tool execution receives no explicit user workspace. Session-engine operations use caller-provided session IDs without ownership checks. `files.ts` checks lexical path containment but not symlink escape. `file-root.ts` fails cross-platform absolute-path rejection.
5. **Authority boundaries need repair.** `console.createWorkspace` accepts a caller-selected paid tier; model pull/delete use ordinary protected procedures despite altering shared infrastructure. `host.addGroupMember` allows a group admin to assign OWNER; member removal lacks last-owner protection. `host-auth.ts` verifies signed client tokens without checking current revocation state in that function; full request-path revocation needs a regression test. `host.connect` probes a user-supplied URL with redirects, requiring an explicit network policy compatible with trusted private hosts.

### Execution and data correctness defects

6. **Quotas block unrelated operations.** `middleware/trpc.ts` enforces chat and pipeline usage on all protected POST requests. Exhaustion can block deletion, settings, approvals and billing. Pipeline count is compared with a node limit instead of validating graph size.
7. **Chat lifecycle and persistence are inconsistent.** `ChatService.ts` does not supply persisted conversation history to the agent loop, ignores selected tools/files, and lacks cancellation propagation. Provider failure can retry the whole operation through Python after side effects. Empty responses have canned completion text. `chat.ts` holds the mutation open until inference finishes; session pagination can repeat boundary rows. IMPORTANT CORRECTION: `hooks/chat-store.ts:409-423` opens SSE concurrently with the mutation, so it is not accurate to claim that this web client always waits for mutation completion to open its stream. Actual first-event timing/replay still needs measurement.
8. **Browser chat state can survive account changes.** `hooks/chat-store.ts` uses the unscoped `flowmind_chat_data` key, restores cached sessions after API failures, skips server loads for cached messages, and removes local sessions even when server deletion fails. Stop aborts the SSE fetch rather than server generation. File submissions contain filenames, not uploaded content.
9. **Pipeline execution paths diverge.** Manual execution includes capabilities that resume, batch and cron paths omit (RAG, sub-pipelines, logging/events). Resume parses paused-node identity from an error string and uses the current graph, not a run snapshot. Scheduling has duplicate hand-written next-run calculators that ignore parts of cron expressions. Scheduled failures can leave runs RUNNING and collapse PAUSED/CANCELLED into FAILED.
10. **Knowledge lifecycle can report inconsistent success.** `knowledge.ts` permits uploads without content, updates counters separately, races base status across parallel documents, omits vector cleanup for base deletion, and uses fire-and-forget document cleanup. Search fallback returns hard-coded relevance scores. Python runtime permits requests when its internal key is unset and exempts webhook paths; local-store save failures can be swallowed. End-to-end ingestion/search between the JS and Python context stores is not yet established.
11. **Refetch can return stale data immediately after mutation.** `hooks/use-query.ts` uses the ordinary cached execution path for explicit refetch, depends on potentially unstable inline fetchers, and lacks stale-response/unmount handling. Mutation errors are swallowed into `undefined`; caller success paths need review.
12. **Unsupported success states remain.** `notifications.sendEmail` claims a later-delivery queue without a demonstrated worker. `app/install.sh/route.ts` uses a questionable relative path and returns a successful placeholder script on failure. Ollama pull can return success for an absent body and ignores parsed error events. Billing's development redirect targets a missing settings route. CLI pipeline execution still needs real-contract verification.
13. **Account and workspace lifecycles are not complete.** Data export omits message contents despite querying them. Account deletion handles a subset of relations and does not establish external-storage cleanup. Workspace creation is not transactional across organization/member creation and does not set the user's active organization, while host-group creation reads `user.orgId`. Delete and last-owner constraints need database-backed tests.

### UI and operational gaps

14. **Shell accessibility and responsiveness need a shared fix.** Sidebar navigation lacks an overflow strategy for its long menu; collapsed controls lack labels; mobile offscreen content remains focusable without a focus/escape lifecycle. Reset-password is not in the public-layout exception list. Keyboard shortcut mounting differs between public/authenticated layouts. Administrative affordances do not consistently follow privileges.
15. **Deployment must be exercised rather than trusted.** Root Dockerfile copies an incomplete workspace-manifest set and installs before the Prisma schema is present. Compose paths under `deploy/` do not resolve to root sources as written; runtime secrets, dependencies, and health commands differ from runtime requirements. Kubernetes and production Compose contain development defaults. Some of these are source-level risk findings; actual build/render/start failures have not yet been measured.
16. **Existing E2E coverage is only three smoke checks.** `e2e/health.spec.ts` checks health, login text and metrics. CI runs root checks but not migration replay, browser journeys or Python runtime tests.

## Follow-ups that are not yet proven failures

- Compare every Prisma model/column with replayed migrations. The read-only data audit found no migration references for marketplace skill tables and several usage fields; establish actual drift on disposable databases before adding a forward migration. Source: `ref:smooth-coffee-planarian`.
- Test message/run/document/account deletion with foreign keys, scheduler recovery after restart, and two concurrent requests for quota/refresh/resume/webhook idempotency.
- Confirm vector dimension/embedding compatibility, durable fallback behavior and namespace deletion across both context-engine implementations. Source: `ref:smooth-coffee-planarian`.
- Verify SAML assertion validation/state replay, WebAuthn login completion, host token revocation, proposal merge conflicts, marketplace payload/paid-install authorization, API-key authentication and MCP capability isolation at their real HTTP boundaries.
- Establish execution concurrency guarantees before recommending multiple API replicas. Module-local emitters, approval/session maps and cron tasks do not themselves provide cross-process coordination. Source: `ref:smooth-coffee-planarian`.

## Completion evidence required

Every supported capability needs an owner/role, UI entry point or documented client command, API/runtime path, persisted result, observable failure state and a verification result. Each flow is marked verified, failed or externally blocked; never silently removed from the inventory. Deterministic provider fixtures test contracts but do not count as real model, billing, OAuth, SMTP or channel verification. Missing credentials must produce actionable unavailable states, not invented successful results.
