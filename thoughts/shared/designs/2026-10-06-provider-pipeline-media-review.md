# Provider pipeline, cron and media review

Date: 2026-10-06. Direct four-layer review under the approved Task-unavailable exception, not independent-agent review.

## Files reviewed

- API: `services/provider-media.ts`, media injection and actor retention in `routers/pipeline.ts`, `routers/mcp.ts` and `services/cron-scheduler.ts`, plus the shared error import/re-export in `services/provider-credentials.ts` and `lib/llm-factory.ts`.
- Packages: llm-router `src/errors.ts`; pipeline-engine `src/types.ts`, `engine.ts`, inference sections in `runners.ts`; MCP executor context and image/audio cases in `src/index.ts`.
- Tests: API media/cron units and `provider-pipeline.integration.ts`; pipeline inference/runners suites; MCP built-in media regressions. Existing text-dispatch review remains historical evidence for its earlier snapshot.

## Overall assessment

APPROVE for the bounded JS pipeline/cron/media credential slice. Python cloud isolation, truthful UI and final cross-boundary observability/browser/Python acceptance remain required before parent task 3.4 can be completed.

## Summary

All pipeline execution entry points retain the authorized initiating actor through fresh text/media callbacks, including a shared child owned by another user and a resumed approval pause. Scheduled jobs revalidate live ownership and resolve credentials at firing; API-owned remote media dispatch replaces package-level `HF_TOKEN` access without returning secrets to execution packages. Missing, unreadable, empty and upstream failures are failed operations rather than successful error strings or image URLs.

## Critical issues

None remaining in the reviewed implementation. The unmodified Python/global-cloud paths are explicitly pending, not covered by this approval.

## Major issues

None remaining within this bounded credential contract. General pipeline coordination, cancellation/replay, tool sandbox and connector authorization are not certified by these changes.

## Minor issues and evidence limits

- `apps/api/src/services/provider-media.ts`: fixed HF endpoints and MIME/content fixtures do not prove live provider protocol, model availability, billing or valid rendered image binaries. The retained FLUX/Whisper endpoints require separately authorized live acceptance.
- `packages/mcp-executor/src/index.ts`, audio file read: existing filesystem access remains a sandbox boundary in parent task 3.5; owner-scoped inference does not establish permission to read arbitrary host paths.
- Pipeline/image size metadata is retained, not proof that the remote model renders the requested dimensions. General ReAct/tool and pipeline resume coordination remain their parent execution tasks.
- Final Python/browser gates and exhaustive logs/Sentry/browser-storage assertions remain subplan phases 5–7. No production build, OS restart or deployed transport acceptance is claimed.

## Four-layer assessment

| Layer | Result | Evidence |
| --- | --- | --- |
| Correctness | PASS within scope | Explicit target retained by all six AI node types and every ReAct iteration; no invented model or unauthenticated runtime fallback; full/single engine media propagation; honest node/tool/run failures. |
| Security | PASS within scope | Protected actors bind callbacks; shared child retains initiating actor; current cron owner/association rechecked; fresh encrypted HF resolution; no package-level cloud secret access; fixed endpoints, header-only authorization and safe failures. |
| Performance | PASS within scope | No eager/scheduled key acquisition; selected-row resolution per dispatch; image/audio input and response bounds; media readers cancel/release on success and failure. |
| Style and maintainability | PASS within scope | Small API-owned media facade, shared typed safe errors and separate connector/inference interfaces; no new provider SDK or schema migration; unrelated tool/connector logic preserved. |

## Verification

- Latest root chain: `pty_e95212bc`, `pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration && git diff --check`.
- Root: 26 typecheck, three lint and 15 test tasks pass; API 193, LLM router 88, pipeline 124 plus one preexisting public-network skip, MCP 46, web 85 and auth 67 tests. Some unchanged tasks are cached.
- Full owned real-DB integration: 11 files, 236 tests pass, including 11 new pipeline/media cases and the prior 15 provider cases.
- New integration cases observe actual outbound auth headers for manual/background, single-node, concurrent batch, shared child, approval resume after rotation/removal, live cron owner/key changes and MCP image/audio. They also verify corruption fails closed with operator opt-in and simulation/options issue no credential reads/inference.
- Focused pipeline: 42 pass plus its existing network skip; MCP built-ins: 27 pass; focused API media/service/factory/cron: 83 pass; focused real-DB pipeline/media: 11 pass. API and pipeline inner-loop typechecks pass but are not substitutes for the root gate.
- Initial fixture failures (single-node signature, safe-message wording and mocked public DNS) and two test type errors were repaired without loosening assertions, production SSRF guards or timeouts. A batch fixture was aligned to the existing `runs` response field, not a production contract change.

Only owned disposable DB/Redis and offline HTTP fixtures were used. Cron timing is a captured fixture callback, not a retry or wall-clock scheduling claim. Temporary audio files and DB records are UUID-owned and cleaned up; no live/paid provider calls or unrelated-service mutation.

## Positive observations

- Real encrypted rows and actual outbound headers prove actor ownership across execution paths, rather than only constructor mocks.
- A child owned by Bob consumes Alice's credentials when Alice initiates an authorized shared-parent run.
- Approval pauses and already scheduled jobs observe committed credential changes at the next dispatch.
- Remote media packages receive outputs and closures, never API keys; local Python transformers remain a separate pending-preservation contract.

## Philosophy compliance

- Guard clauses: PASS for malformed targets, absent callbacks, missing credentials and unsupported models.
- Parsed state: PASS for changed inference targets and bounded media responses; existing graph/tool schemas are not newly certified.
- Atomic predictability: PASS; closures retain actor identity, not credential snapshots or global mutations.
- Fail loud: PASS; missing/empty/upstream inference becomes a safe failed operation.
- Intentional naming: PASS; separate text/media/connector contracts and fixed typed failure categories.
- Frontend checklist: not applicable; no UI code changed in this slice.
