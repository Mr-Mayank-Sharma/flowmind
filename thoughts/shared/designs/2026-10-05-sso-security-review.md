# Provider-only security confirmation review

## Files reviewed

- `packages/auth/src/{oauth-security,oauth-session,oauth-link,mfa,sessions,index}.ts`
- `packages/db/prisma/schema.prisma` and migration `20261005020000_provider_security_confirmation`
- `apps/api/src/lib/{oauth-attempt,browser-auth,log-redaction}.ts`, `routers/auth.ts`,
  browser-security middleware and authentication context
- Web auth transport/types, provider navigation, OAuth callback, MFA settings,
  provider settings, provider confirmation form and provider MFA setup
- OAuth integration tests, browser journeys/HTTP fixtures, transport/navigation
  unit tests and the assurance/operator documents

## Overall assessment

APPROVE the Google/GitHub provider-only security slice of 3.3.3b under the
explicitly accepted provider-session assurance policy. This is not forced fresh
provider authentication, live-provider verification, or approval of the still
unsafe SAML/passkey contracts being addressed in 3.3.4.

## Four-layer findings

- Correctness: proof is bound to an operation, original session, security version
  and exact verified source identity. Callback and final enrollment/linking
  recheck those bindings. Invalid factors commit failure counters; concurrent
  confirmations have one winner. Security changes atomically replace sessions.
- Security: password accounts cannot downgrade to this path. Existing MFA
  requires an unused local factor before the provider round trip. Enrollment
  tokens are hashed, secrets encrypted with user-bound authenticated context,
  and both expire after ten minutes. No generic reusable security grant exists.
  The second target-provider link retains the source-account binding; neither
  email claims nor client-supplied callback actions establish ownership.
- Performance: provider HTTP remains outside transactions. Indexed lookups and
  user-then-session row locks keep critical sections bounded. The refresh path
  does not acquire an inverse user lock. Retention remains a lifecycle task.
- Maintainability/UI: shared factor/session helpers preserve password flows.
  Discriminated callback results distinguish enrollment, target navigation and
  completed session replacement. Forms explain provider-session assurance and
  expose loading, unavailable-provider, cancellation, error and retry states.

## Critical / major issues

None outstanding in this bounded implementation. Earlier browser failure was a
test observation error: reading a source response body after cross-site target
navigation lost Chromium's response resource. The test now asserts the actual
target URL and durable source/target attempt bindings before completing the
second proof. No application bypass or weakened identity assertion was added.

## Minor issues and limitations

- `apps/api/src/lib/oauth-attempt.ts:29`: expired attempts and associated cookie
  pressure still need lifecycle/operation-budget work in 3.7/6.2.
- `packages/auth/src/mfa.ts:198`: used/expired provider enrollment records retain
  encrypted setup material until retention cleanup; expiry and one-use are
  enforced now, not physical deletion. This remains part of 6.2.
- `e2e/fixtures.ts:15`: pacing shared-loopback requests against the unchanged
  global budget is not proof of correct production rate-limit identity.
- `e2e/oauth.spec.ts:60`: provider HTTP fixtures and explicit return links are not
  live consent, redirect, PKCE or credential-freshness evidence. Physical-device,
  responsive and comprehensive accessibility checks remain separate tasks.

## Positive observations

No provider credentials, enrollment secrets or recovery codes enter persistent
browser storage. The callback strips its URL before exchange and performs one
request under React effect replay. Only pre-consumption missing authentication
can refresh/retry; rejected provider proof cannot replay a consumed callback.
No email merge, legacy verification backfill or identity transfer was introduced.

## Verification

- Root `pnpm typecheck`, `pnpm lint`, `pnpm test` pass sequentially: 26 typecheck,
  three lint and 15 test tasks. Web: 50 tests; API: 99; auth: 13. Pipeline: 97
  passes and one pre-existing public-network skip. Some unchanged tasks cached.
- E2E TypeScript passes. Real-DB integration: seven files, 118 tests pass,
  including 63 OAuth cases (23 new provider-security cases).
- Latest full `pnpm test:e2e`: 19 pass in 9.4 minutes, one worker, zero retries.
  Thirteen OAuth journeys include Google/GitHub enrollment and disable, expired
  access at both callback/confirmation, two-provider linking and wrong-subject
  rejection. Test-owned API/web servers stopped normally.
- All 19 migrations replay from empty on owned `flowmind_sso_clean`; Prisma
  reports no difference. `git diff --check` passes. No existing user database
  was modified. No full production build or deployment is claimed.
- Optional Qdrant compatibility warning remains unchanged and nonfatal.

## Philosophy checklist

Guard clauses, trusted boundary parsing, atomic transitions, explicit failure
contracts and intentional naming pass. UI reuses project typography, palette,
spacing and depth; loading uses Lucide and respects reduced motion. Broader
visual/keyboard acceptance remains phase 7, not inferred from these journeys.
