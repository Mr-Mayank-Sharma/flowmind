# Provider credential UI and observability review

Date: 2026-10-06. Direct review under the approved Task-unavailable exception;
not an independent-agent review. This covers the incremental phase-3.4 provider
UI and observability changes, not the pre-existing authentication diff or the
whole product. References are to this working-tree snapshot.

## Files reviewed

- Web `lib/api/{core,models,chat}.ts`, `lib/provider-models.ts`,
  `hooks/{use-provider-models.ts,chat-store.ts}`, `app/models/page.tsx`,
  `app/tools-v2/page.tsx`, `components/chat/{chat-input,model-selector}.tsx`,
  `components/models/provider-credential-controls.tsx`.
- Web `__tests__/{provider-models,chat-store}.test.ts`,
  `e2e/provider-credentials.spec.ts` and shared browser fixture/budgets.
- API `__tests__/provider-observability.test.ts`, existing Pino redaction/sink,
  actual installed Sentry SDK declarations and production capture boundary.
- Approved subplan, preceding text/media/API/Python reviews, completion matrix,
  E2E instructions and the incremental diff against the existing dirty tree.

## Overall assessment

APPROVE for the reviewed credential UI/observability logic. Final combined and
uncached gates below now verify the reviewed snapshot; parent task 3.4 is
complete for its bounded credential contract, not live or whole-product readiness.

## Summary

The UI uses typed owner status and explicit provider/model identity without
equating a stored key with verified readiness. Shared ephemeral key controls
guard owner/epoch/form lifetime, refetch authoritative status and expose source
and failure states honestly. Cancellation after an already submitted save does
not revoke that mutation or permit delayed paid-model selection.

## Critical issues

None identified with at least 80% confidence in the reviewed incremental slice.
The shared filesystem/tool/session defects are existing parent task 3.5 work,
not certified by credential isolation or this review.

## Major issues

None outstanding in this slice. Review repairs are included: refresh disables
active form controls; existing unsupported API-key rows remain manageable; the
form-current predicate is checked after saved-key status refresh. The latest
cancelled-editor browser regression passed in isolation before the full rerun.

## Minor issues and retained limits

- Full keyboard/mobile/focus-trap/layout acceptance remains parent phase 7;
  changed controls cover labels, Escape, cancellation and focus restoration.
- Operator-funded UI is explicitly a response fixture, not production flag
  verification. Real policy resolution is tested separately in API suites.
- The browser chat-send assertion intercepts before generation. No live key,
  paid provider, physical-device, deployment or external Sentry claim is made.
- Existing broad chat/session DTO `any` and non-provider cache/history/cancel
  behavior remain phase 4 work; this change introduces no new `any`.

## Four-layer findings and positive observations

- **Correctness:** `provider-credential-controls.tsx:49–70,119–145` clears drafts
  before waiting, guards owner/form lifetime, refreshes real status and emits
  constant failures. `model-selector.tsx:53–69` requires explicit eligibility
  and rechecks cancellation after refresh. Files stay the third chat argument;
  provider is the fourth. Missing-key choices remain visible without a paid
  default, and local lists use actual installed-model DTOs.
- **Security:** `lib/provider-models.ts:4–11,24–40` binds account+epoch, separates
  text eligibility from key management and rejects controls before trimming.
  `provider-credential-controls.tsx:21–91` keeps reveal/draft state ephemeral.
  `provider-credentials.spec.ts:62–296` covers owned encrypted CRUD, another
  account, storage absence, stale-owner results, safe failed saves and cancelled
  delayed completion. `provider-observability.test.ts:20–74` exercises actual
  normalized errors through Pino/Sentry with no external transport.
- **Performance:** `use-provider-models.ts:23–45` bounds concurrent reads to four
  endpoints, suppresses stale generations and clears unavailable data. It retains
  no settled secret/status cache or request loop. Existing real browser budgets
  and zero retries remain; native test processes/clients are cleaned up.
- **Style/maintainability:** shared typed helpers, hook and one key form replace
  duplicated raw-key handling. Existing design tokens, Lucide icons and
  feedback/interaction patterns are preserved without dependencies or redesign.
  Tool Registry's alternate editor links to Model Hub instead of retaining drafts.

## Philosophy compliance

- Guard clauses and typed parsed DTOs: PASS for changed boundaries.
- Predictable ownership/status/selection and loud safe failures: PASS.
- Intentional naming and shared rather than duplicated secret behavior: PASS.
- Frontend typography/color/spacing/depth: existing intentional system preserved;
  no unrelated restyling or unnecessary motion introduced.
- Review correctness, security, performance and maintainability: completed;
  source conclusions are bounded, not live-integration or whole-product claims.

## Verification

- Focused web helpers/store: 19/19; web TypeScript/focused lint pass.
- API observability: 8/8; API TypeScript/focused lint pass.
- Separate sanitized Python: 84/84, 28 existing non-failing warnings.
- Cancelled-editor browser: `pty_92831cf0`, 1/1, exit 0.
- Tracked and all six new code/test files pass explicit whitespace checks.
- Combined final `pty_b13d62dc`, exit 0: 26/3/15 root tasks, 245/245 owned API
  integration cases, E2E TypeScript/diff and 40/40 browser journeys in 21.7
  minutes, including all eight provider cases. One worker, zero retries and
  unchanged real budgets. Earlier interrupted full run is not accepted evidence.
- Forced root typecheck/lint: 26/3 tasks, zero cached. The chained shorthand
  `pnpm test --force` failed pnpm parsing; corrected `pnpm run test --force`,
  `pty_8eb4e891`, exit 0, verifies 15 tasks uncached, API 246/20 files (including
  observability eight), web 101/7 files. Exact evidence and remaining external
  limits are published in the canonical subplan, matrix and provider contract.
