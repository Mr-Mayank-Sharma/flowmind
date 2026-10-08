# Provider Python isolation review

Date: 2026-10-06. Direct four-layer review under the approved Task-unavailable exception; not an independent-agent review.

## Files reviewed

- `packages/agent-runtime/src/{inference_bridge,llm_router,providers,main,orchestrator}.py`
- `packages/agent-runtime/tests/{conftest,test_inference_bridge,test_inference_isolation,test_webhooks}.py`
- `packages/agent-runtime/tests/fixtures/bridge_probe.py` and runtime `.env.example`
- `apps/api/src/services/ChatService.ts`, its unit tests and `apps/api/src/__integration__/python-inference.integration.ts`
- Existing API inference plugin, fresh owner facade and normalized error contracts at their Python consumer boundary

## Overall assessment

APPROVE for subplan tasks 5.2–5.4 only. Python inference now uses authenticated, request-local API content/events rather than environment provider keys or raw-key handoff. UI, final browser/observability acceptance and parent task 3.4 remain incomplete.

## Four-layer assessment

| Layer | Assessment | Evidence |
| --- | --- | --- |
| Correctness | PASS within scope | Frozen owner/target context, fresh bridge invocation per generation, strict selection and normalized complete/SSE parsing; missing, unreadable, truncated and empty responses are terminal before tool/plan execution. |
| Security | PASS within scope | Service authentication precedes chat parsing; aliases agree with the API; missing/duplicate/combined/browser credentials and Origin headers are denied. No cloud SDK/environment-key execution or shared owner-availability cache remains. Public webhook contexts cannot call the bridge, even with a matching owner ID. |
| Performance/resources | PASS within scope | Bounded request/event/total sizes, request-local HTTP clients, explicit generator closing and cancellation. Cached local transformer generation is off the event loop; no provider secret is held between iterations. |
| Style/maintainability | PASS within scope | Typed parsed boundaries, fixed error codes/messages, one API credential authority and no new SDK, migration or connector rewrite. |

## Critical and major issues

No remaining critical or major findings in this bounded inference change after the repairs below. This does not waive retained parent-plan security/hosting requirements.

## Review repairs

- `src/orchestrator.py:343–349,409–415`: explicitly close parent generators when an error frame interrupts agent/plan generation. Two tests assert cleanup before event-loop shutdown, not eventual garbage collection.
- `apps/api/src/__integration__/python-inference.integration.ts:35–54`: guard malformed probe output and ended processes so fixture failure rejects rather than hanging or throwing an unhandled parser error.
- The plain JS-to-Python caller uses the configured service alias and explicit owner/target, validates its reply and preserves safe failures. Removed legacy automatic retries: replaying a tool-capable generation after a credential failure could repeat side effects; no timeout, limiter or underlying retry infrastructure was weakened.

## Verification

- Latest root chain `pty_62e278a2`, exit 0: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration && git diff --check`.
- Root tasks: 26 typecheck, 3 lint and 15 test tasks pass. API 238/19 files, LLM router 100/5, pipeline 124 plus its existing public-network skip, MCP 46, web 85 and auth 67. Some unchanged tasks are Turbo-cached.
- Full owned DB/API integration: 245/245 across 13 files, 37.82 seconds. Five cross-language cases use actual Python processes and owned loopback API HTTP, real encrypted A/B rows and actual outbound adapter headers through offline cloud fixtures. Rotation/deletion between real Python agent steps, corruption, secret-echo errors and wrong service tokens are covered.
- Separate sanitized/offline Python gate: `python -m pytest tests -q`, 84/84 in 0.62 seconds. Existing TestClient/UTC deprecation warnings are non-failures. Includes auth-before-parse, alias/context isolation, terminal errors/no tools, explicit cleanup/cancellation, local-only webhook inference and offline cached-loader arguments.
- Focused cross-runtime integration/typecheck/lint: 5/5 and exit 0 after the review repairs. Earlier `pty_7512ce44` is a passing pre-repair snapshot, not the latest result.
- No live cloud request, provider credential, paid inference, real host tool execution or unrelated-service operation was used. The Python test probe has a minimal sanitized environment and an exact owned-API transport allowlist; its provider requests are intercepted by API-side fixtures.

## Evidence limits and retained parent work

- `src/main.py:49–50`: unrelated non-chat runtime endpoints retain the preexisting missing-token ingress behavior; this review certifies the new cloud-capable chat/bridge boundary, not every runtime endpoint. Broader hosting/privilege isolation remains parent 3.5.
- `src/main.py:337–370`: the old local-only `/llm/generate` endpoint retains its preexisting error-as-content/default behavior. JS runners no longer invoke it; general runtime/model lifecycle repair remains later work.
- `src/orchestrator.py:421–497`: successful-plan template/tool handling, sandboxing, history/coordinator semantics and general channel identity/signature mapping are not certified by this credential slice.
- `src/providers.py`: cached configuration/weight presence and offline fixture loader arguments do not prove a valid local model or optional SDK interoperability. An already-running `asyncio.to_thread` local generation cannot be forcibly recalled on cancellation. Local artifact trust remains hosting work.
- Primary Transformers signatures were checked at [model loading](https://huggingface.co/docs/transformers/main/en/main_classes/model) and [tokenizer loading](https://huggingface.co/docs/transformers/main/en/main_classes/tokenizer). Documentation plus offline argument assertions are not a live cached-model acceptance test.
- FastAPI ingress uses ASGI fixture tests; cross-language probes exercise real Python bridge/orchestrator → owned API HTTP → encrypted credentials → adapter fixtures. Neither is a production uvicorn/container startup or protected deployed transport proof.
- Service-token compromise remains a trusted-backend/all-existing-owner boundary. TLS/private production transport, paid provider protocol/model/billing checks, browser secret storage and configured Sentry observability remain explicit acceptance limits.

## Positive observations

- Provider keys never enter Python; fresh API resolution is proven with committed database mutations between actual Python tool iterations, not only resolver mocks.
- Safe error categories/status survive both languages without upstream bodies, keys, exception causes or an alternate-provider success.
- Public webhook local behavior is preserved while cloud execution is denied independently of external user IDs and operator opt-in.

## Philosophy compliance

Guard clauses, parsed state, predictable request-local ownership, fail-loud inference and intentional naming pass within this slice. Frontend visual checks are not applicable; UI implementation has not begun.
