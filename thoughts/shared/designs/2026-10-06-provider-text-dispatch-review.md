# Provider management and text-dispatch review

Date: 2026-10-06. Direct review under the approved Task-unavailable exception, not independent-agent review.

## Files reviewed

- API: `services/provider-credentials.ts`, `lib/config.ts`, `lib/llm-keys.ts`, `lib/llm-factory.ts`, `routers/tools-v2.ts`, `routers/models.ts`, `index.ts`, `services/ChatService.ts`, `routers/chat.ts`, `services/cron-scheduler.ts`, and actor-factory changes in `routers/pipeline.ts`.
- Packages: provider-registry `src/index.ts`; llm-router `src/engine.ts`, `errors.ts`, `models.ts`, `agent-loop.ts`, `providers/response.ts`, and OpenAI, Anthropic, Google and Ollama adapters; pipeline-engine's optional provider/model request contract in `src/types.ts`.
- Verification: API provider service/policy/router/factory/chat/cron unit suites and real-DB provider integration; LLM engine/agent-loop/local-cache/provider-safety/Ollama suites; relevant environment examples.

## Overall assessment

APPROVE for this bounded management/text-dispatch slice. This does not approve completion of parent task 3.4 or deployment: pipeline runners/media, Python cloud isolation and provider UI still require their approved implementation and adversarial evidence.

## Summary

The API owns encrypted credential resolution, derives ownership from protected actors or revalidated jobs, and resolves only the selected provider at each dispatch. Mutable registry secrets, all-user startup decryption, first-provider/model-family fallbacks and JavaScript chat's alternate-runtime fallback are removed. Safe adapter boundaries drop error bodies and credential-bearing exceptions before logging or persistence; fragmented streams terminate honestly and close their readers.

## Critical issues

None remaining in the reviewed implementation. Unmodified runtime/media paths below prevent an overall isolation or production-readiness claim.

## Major issues

None remaining in this bounded slice after the selection-snapshot and error-callback repairs. Pending pipeline/Python/UI contracts are tracked explicitly in the approved subplan, not waived by this assessment.

## Minor issues and evidence limits

- Adapter protocol fixtures prove local handling and credential headers, not live model support, key validity, billing, remote HF operation or cross-provider streaming interoperability. Google header documentation is primary-source evidence, not a live endpoint test.
- Provider JSON is checked at its response boundary and at required protocol fields, not treated as a fully verified upstream schema. Live protocol acceptance remains separate.
- API recreation proves encrypted persistence without global seeding, not an operating-system process restart, container deployment or production transport configuration.
- Root TS gates do not run Python tests. Existing browser evidence predates the provider work; final provider browser/Python gates remain required.

## Corrected findings

- `apps/api/src/lib/llm-factory.ts`, `buildOwnerProviderFacade`: copy the selected provider/model rather than retain the caller's mutable target object. Regression mutates the original object and verifies the original selected endpoint/model.
- The same facade's `reportError`: an error consumer must not replace a missing-credential error with an arbitrary secret-bearing exception. Regression proves the original typed safe failure, one callback and zero HTTP requests.
- Root lint failures from an obsolete startup logger and two multiline `it.each` expressions were corrected. Failed runs remain historical evidence rather than being relabeled successful.

## Four-layer assessment

| Layer | Result | Evidence |
| --- | --- | --- |
| Correctness | PASS within scope | Strict targeting; unique exact legacy identity; installed-local defaults; provider alias identity; fresh per-dispatch keys; honest empty/truncated/error outcomes; cron terminal-state guard. |
| Security | PASS within scope | Owner/provider composite queries; authenticated CRUD; control/size guards; default-deny operator funding; corrupt personal keys fail closed; no global key store or error cause/body/URL exposure; header-only Google authentication. |
| Performance | PASS within scope | No eager/schedule-time decryption; exactly one underlying stream invocation; local metadata cache keyed by runtime URL; stream cancellation/release on terminal/error/EOF. Fresh selected-row reads are intentional, not a secret cache. |
| Style and maintainability | PASS within scope | Typed safe errors and parsed boundaries; API-owned policy; small shared response helpers; existing graph/connector logic preserved rather than opportunistically rewritten. |

## Verification

- Latest application snapshot: `pty_f11e5e9f`, exit 0, exact root chain `pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration && git diff --check`.
- Root: 26 typecheck, three lint and 15 test tasks pass; API 173 tests, LLM router 88, web 85, auth 67, pipeline 97 plus one preexisting public-network skip. Some unchanged tasks are cached.
- Full owned DB/API integration: 10 files, 225 tests pass, including 15 provider cases. These inspect actual complete/stream headers through encrypted A/B rows for OpenAI, Anthropic, Google and Groq, interleaved owners, rotation/removal and agent-step changes.
- Provider safety: 55 offline cases cover headers/URLs, fragmented UTF-8/SSE/NDJSON, error/status sanitization, tool fragments, empty/truncated results, callback failure, terminal peers remaining open and reader cleanup.
- Focused facade/chat/cron rerun: 41 tests pass. Its chained focused lint command later timed out without diagnostic output; the subsequent completed root lint above is the gate, not that timeout.
- Earlier bounded runs: `pty_61681678` root exit 0 and `pty_b7f9036e` full integration 225/225. They precede the two facade-hardening regressions and are superseded for the latest snapshot by `pty_f11e5e9f`.

All cloud HTTP calls use fixtures; only the checked-in owned disposable database/Redis are used. No paid/live provider requests, assertion/rate/retry weakening, production mutation, commit or unrelated-service changes.

## Positive observations

- Two-owner integration tests observe actual adapter authorization headers, not merely mocked resolver return values.
- Rotating/deleting a real encrypted row changes the next inference inside the same agent loop/facade; an acquired in-flight call is not falsely claimed recalled.
- Unreadable personal rows are visible and terminal even with operator opt-in; source, readable personal key and execution support remain separate metadata.
- Stream errors are neither swallowed nor stored as successful empty answers; resource cleanup and callback counts are asserted.

## Philosophy compliance

- Guard clauses: PASS for invalid owner/provider/request/setup and missing credentials.
- Parsed state: PASS for changed credential/target/role/numeric boundaries; strict bridge schemas remain a later task.
- Atomic predictability: PASS; metadata reads do not seed secrets, selection is copied, and each dispatch has an explicit actor/target.
- Fail loud: PASS in reviewed adapters/chat; pending pipeline runner/Python repairs are not claimed complete.
- Intentional naming: PASS; source/status/typed failure and per-dispatch ownership are explicit.
- Frontend checklist: not applicable to this slice; no UI implementation was changed.

## Remaining delivery boundaries

- Subplan 4.4–4.6: remove pipeline inference-error success strings/local model rewriting/raw runtime fallback; propagate provider identity and owner-bound HF callbacks through all execution paths and MCP media; add actual pipeline/cron/media dispatch evidence.
- Phase 5: authenticated bounded API inference bridge and request-local Python cloud context; remove environment/global-cloud execution and deny public webhook cloud escalation.
- Phase 6: explicit provider selection, truthful owner status, rotation/removal controls, ephemeral drafts and stale-account guards.
- Phase 7: complete adversarial/log/browser/Python evidence and final root/full integration/browser gates; retain external acceptance blockers.
