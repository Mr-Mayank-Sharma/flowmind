# Authenticated API inference bridge review

Date: 2026-10-06. Direct four-layer review under the approved Task-unavailable exception, not independent-agent review.

## Files reviewed

- API: `plugins/internal-inference.ts`, registration in `index.ts` and integration `fixtures.ts`, cancellation in `lib/llm-factory.ts`, internal-inference unit and real-DB integration suites.
- LLM router: internal cancellation type in `types.ts`, signal propagation in all four provider adapters, `providers/response.ts` reader cleanup and provider-safety regressions.
- Existing management/text and pipeline/media reviews remain historical evidence for their respective snapshots.

## Overall assessment

APPROVE for subplan task 5.1, the bounded API bridge. Python request-local isolation, provider UI and final cross-boundary/browser/Python acceptance remain required; parent task 3.4 is not complete.

## Summary

Both bridge routes require unambiguous service authorization before JSON parsing or owner lookup, reject browser credentials/origins, and check that the supplied backend owner exists. Strict bounded requests and normalized content/events keep credential resolution entirely inside the API. Client disconnects and streaming failures propagate cancellation to dispatch and response readers without exposing raw exception reasons.

## Critical issues

None remaining in the reviewed bridge implementation. The still-unmodified Python cloud/environment paths are pending, not covered by this approval.

## Major issues

None remaining within task 5.1. A compromised trusted backend can request inference for any existing owner; this is the documented service trust boundary, not tenant authentication.

## Minor issues and evidence limits

- `apps/api/src/plugins/internal-inference.ts:84–92`: service authentication is verified locally; protected TLS/private transport and deployed token handling are not certified by these fixtures.
- `packages/llm-router/src/providers/response.ts:21–31`: bridge input/output and queued event sizes are bounded, but existing upstream successful-body/frame buffering is not a general provider/network quota defense. Broader resource budgets remain parent task 3.7; no live-provider protocol or billing acceptance is claimed.
- Python does not yet consume this bridge. Runtime ingress, local-transformer preservation, terminal Python generation errors and Python resource cleanup remain tasks 5.2–5.4.
- Final logs/Sentry/browser-storage observability assertions and provider browser journeys remain phases 6–7. Root TypeScript gates do not execute Python tests.

## Four-layer assessment

| Layer | Result | Evidence |
| --- | --- | --- |
| Correctness | PASS within scope | Strict role/tool/target/option schemas; owner existence; normalized complete/chunk/done results; no done after failure or overflow; cancellation reaches actual adapters. |
| Security | PASS within scope | Authentication before parsing; missing configuration fails closed; duplicate/combined credential headers and browser origins/tokens rejected; no raw-key/base-URL input; errors drop raw bodies, parser input and causes. |
| Performance | PASS within scope | 512 KiB request/event/queued-buffer guards, 2 MiB stream total, bounded nested JSON; pending readable and writable queues counted; abort listeners removed and readers cancelled/released. |
| Style and maintainability | PASS within scope | Isolated Fastify scope and explicit internal options; shared typed failures; internal-only AbortSignal; unchanged existing rate limits and timeout values; no new SDK or migration. |

## Repairs and verification

- Direct review corrected the stream guard to count both readable and writable pending buffers (`internal-inference.ts:152`) and added cooperative response-reader cancellation (`response.ts:26–60`). A caller abort cannot consume a buffered terminal frame and become successful completion.
- Latest gate `pty_4580a617` exited 0 for `pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration && git diff --check`.
- Root: 26 typecheck, three lint and 15 test tasks pass. API 230, LLM router 100, pipeline 124 plus its preexisting network skip, MCP 46, web 85 and auth 67 tests; 10 unchanged test tasks are cached.
- Full owned real-DB integration: 12 files, 240/240 pass in 41.67 seconds, including four authenticated bridge cases and all prior credential/pipeline/auth cases.
- Bridge unit suite: 37 passing cases covering pre-parse auth, strict bounds, unsafe provider/parser failures, overflow and real owned-loopback client disconnects for complete and stream.
- Provider-safety suite: 67 passing cases, including all four adapters' caller-signal propagation and open-reader cancellation, with exactly one safe error and no done after abort.
- Real encrypted A/B rows are interleaved through actual outbound complete/stream adapter headers. Rotation refreshes the next dispatch; removal/corruption prevents HTTP; provider 401 credential echoes are discarded while safe status is retained.
- Initial unit-test optional-index type errors were fixed without loosening assertions. Earlier `pty_4cba2128` passed before the final buffer/reader repairs; the latest gate includes both repairs.

Only owned DB/Redis, fixture HTTP responses and tool-owned ephemeral loopback sockets were used. No live/paid provider calls, deployed transport checks or unrelated-service changes.

## Positive observations

- Python will receive normalized content/events, not a stale or reusable provider key.
- Authentication precedes both JSON errors and owner lookup, and the encapsulated error handler prevents raw parser failures reaching the application's global logger/Sentry handler.
- Real owner rows and actual auth headers establish isolation beyond facade mocks; separate open-reader regressions establish cleanup beyond transport signal forwarding.

## Philosophy compliance

- Guard clauses: PASS for authentication, schema, owner and resource failures.
- Parsed state: PASS for strict request and normalized response contracts.
- Atomic predictability: PASS; request-local controller and actor-bound resolver, no credential/global mutation.
- Fail loud: PASS; typed HTTP/SSE failures without empty success or done after failure.
- Intentional naming: PASS; distinct internal options, authorization, error payload and reader helpers.
- Frontend checklist: not applicable; no UI code changed in this slice.
