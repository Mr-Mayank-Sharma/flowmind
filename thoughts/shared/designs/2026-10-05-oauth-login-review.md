# OAuth login vertical-slice review

## Files reviewed

- `packages/auth/src/{oauth,index,sessions}.ts` and existing MFA issuance boundaries.
- `packages/db/prisma/schema.prisma` and `20261005000000_oauth_attempts/migration.sql`.
- `apps/api/src/{routers/auth,lib/oauth-attempt,lib/browser-auth,plugins/browser-security}.ts`.
- Web callback, login, auth provider/client/transport, layout exclusion and Next headers.
- `apps/api/src/__integration__/oauth.integration.ts`.
- `e2e/{oauth.spec,oauth-http-fixture,api-bootstrap,playwright.config}.ts` and E2E TypeScript configuration.

## Overall assessment

APPROVE task 3.3.3a only. This is not approval of full authentication or production
readiness; linking, legacy recovery and SSO security reauthentication remain 3.3.3b.

## Summary and four-layer analysis

- Correctness: atomic PostgreSQL consumption precedes exchange; provider/redirect,
  browser binding, expiry and replay are checked. Independent concurrent callbacks
  create one user/account; exact verified subject, not current email, identifies
  returning users. Strict Mode shares one callback promise and local MFA still
  gates ordinary credentials. Expiry, denial and unavailable dependencies fail
  explicitly rather than silently retrying consumed state.
- Security: state/verifier hashes only are durable; the raw verifier is HttpOnly.
  Trusted-origin mutation, S256, fixed endpoints, bounded response bodies and
  generic provider errors prevent weaker fallback paths. Existing email/legacy
  accounts are not auto-linked or promoted. New provider tokens are not persisted.
  Callback secrets are stripped before exchange and excluded from referrers and
  caches; only a sanitized return path is browser-persisted.
- Performance: indexed state/subject lookups, bounded provider payloads and a
  shared ten-second deadline bound individual exchanges. Database transactions
  contain no network calls. Durable-attempt cleanup and cookie pressure are not
  solved by this slice; retain those operational limitations rather than claim
  indefinite safe growth.
- Maintainability: API and package share profile exchange, and transport/browser
  behavior is exercised against the real application. Fixtures exist only in
  test modules, reject unexpected external requests, and validate client/redirect/
  PKCE contracts. Broad product changes already in the worktree are not certified
  by this bounded review.

## Critical and major issues

No unresolved critical or major finding was established within the login slice.
Legacy account recovery and SSO-only security changes remain release blockers,
not silently completed. Existing SAML/passkey issues remain separate plan tasks.

## Minor issues and evidence limits

- `apps/api/src/lib/oauth-attempt.ts:28`: persisted attempts have expiry but no
  retention job; per-attempt cookies can accumulate until browser expiry. Track
  operation limits/retention in 3.7 and 6.2 (confirmed operational limitation).
- `e2e/oauth.spec.ts:39`: the simulated provider returns via a document link, not
  a live HTTP redirect. The earlier synthetic 302 navigation stalled intermittently;
  its cause was not established. Passing fixtures do not prove live provider
  consent, redirect, PKCE support or fresh-authentication semantics.

## Positive observations

Atomic durable state, mandatory verified profiles and refusal to promote legacy
links remove the prior profile-trust/email-linking shortcuts without replacing
them with test-only production behavior. The provider-button accessible-name
regression was fixed by hiding decorative initials/icons, not weakening locators.

## Verification

- Sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`: pass; unchanged
  packages may use Turbo cache. One pre-existing public-network test remains skipped.
- `pnpm exec tsc --noEmit -p e2e/tsconfig.json`: pass.
- `pnpm test:integration`: seven files, 81 tests pass, including 26 OAuth cases.
- `pnpm test:e2e`: 13 tests pass, one worker, zero retries; seven OAuth journeys.
- All 17 migrations replay on owned disposable `flowmind_oauth_clean`;
  Prisma reports no schema difference. No existing user database was touched.
- `git diff --check`: pass. No commits or pushes.

## Philosophy compliance

- Guard clauses and parsed state: bounded inputs, trusted typed provider identity,
  explicit purpose/binding/expiry checks before side effects.
- Predictability and loud failure: atomic state/user creation, no memory or
  fabricated-identity fallback, no partial-login credentials.
- Naming: distinct start/consume/exchange operations with specific error reasons.
- UI: existing tokens and typography retained, responsive bounded form, labeled
  factor input, inline failure/restart, Lucide icons and reduced-motion loading.
  No decorative animation was added to the security flow. Full typography,
  composition/theme/viewport redesign remains phase 7, not claimed here.
