# Password-authenticated OAuth linking review

## Files reviewed

- `packages/auth/src/{oauth,oauth-link,mfa,sessions,session-credentials,index}.ts`
- `packages/db/prisma/schema.prisma` and migration `20261005010000_oauth_link_binding`
- `apps/api/src/lib/oauth-attempt.ts`, `routers/auth.ts`, authentication context/transport
- `apps/web/src/lib/api/{auth,core}.ts`, `hooks/use-auth.tsx`, callback page,
  `components/settings/{provider-settings,security-tab}.tsx`, settings page
- OAuth integration tests, browser OAuth fixtures/journeys, `e2e/fixtures.ts`,
  browser transport unit tests and associated operator documentation

## Overall assessment

APPROVE only the password-authenticated linking and same-owner legacy-recovery
slice of 3.3.3b. Provider-only security confirmation is not implemented or approved
by this review; its separately accepted assurance policy is recorded in
`2026-10-05-sso-security-assurance.md`. SAML/passkey and wider product tasks remain.

## Four-layer findings

- Correctness: purpose, durable family and security version are checked before
  consumption and again under locks after provider exchange. Competing callbacks
  cannot create two replacement families. PostgreSQL uniqueness arbitrates
  different-owner conflicts without orphan users or identity transfer.
- Security: password and unused local factor are required at initiation. Browser
  state/PKCE remains one-use; callback cannot supply an arbitrary owner. Exact
  same-owner legacy recovery clears old local token columns, not remote grants.
- Performance: fixed provider requests remain outside database transactions;
  indexed state/session/identity lookups and short user-then-session locks avoid
  network-bound lock retention. Attempt retention remains a separate task.
- Maintainability/UI: existing shared auth transport, validation, cards and tokens
  are reused. Loading, configuration absence, retry and failure states are
  explicit. Labels, Lucide icons and reduced-motion loading are retained.

## Critical / major issues

None outstanding in this bounded slice. A confirmed error-contract defect was
fixed before this final review: provider rejection previously returned 401,
causing automatic refresh and replay of an already-consumed callback. At
`apps/api/src/routers/auth.ts:156`, only missing link authentication returns 401
before consumption; state/provider failures return 403. API and transport
regressions assert one exchange and no replay.

## Minor issues and limitations

- `apps/api/src/lib/oauth-attempt.ts:29`: expired attempt retention and per-browser
  cookie pressure remain pending tasks 3.7/6.2; expiry is enforced, not cleanup.
- `e2e/oauth.spec.ts:58`: the provider fixture returns through an explicit link,
  not live consent or HTTP-redirect evidence. Earlier intermittent navigation
  timeout causes were not conclusively established. Sanitized path/status
  diagnostics are retained; subsequent full suites pass.
- `e2e/fixtures.ts:15`: browser contexts share one loopback IP. Observed 429s are
  addressed by waiting for the real advertised budget reset before journeys,
  not by raising limits, clearing counters, bypass headers or retries. Production
  rate-limit identity semantics remain pending task 3.7.

## Positive observations

No email merge, ownership transfer, verified timestamp backfill, provider-secret
persistence or production fixture bypass was introduced. Credential change and
all-family revocation/new-family issuance are atomic. Failure evidence does not
log callback queries, headers or bodies.

## Verification

- Sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`: pass; 26 typecheck,
  three lint and 15 test tasks. One existing public-network test remains skipped.
- E2E TypeScript: pass. Integration: seven files, 95 passing tests, including
  40 OAuth tests (14 linking cases).
- Latest full `pnpm test:e2e` after the error-contract change: 15 pass in 6.5
  minutes, one worker, zero retries, including both new settings journeys with
  expired access at callback. Prior paced full run: 15 pass in 6.4 minutes.
- All 18 migrations replay from empty on owned `flowmind_link_clean`; Prisma
  reports no difference. Owned upgraded databases also match. No existing user
  database was migrated. `git diff --check` passes.
- The optional Qdrant compatibility warning is unchanged; no full production
  build, live provider or release readiness is claimed.

## Philosophy checklist

Guard clauses, boundary parsing, atomic transitions, explicit failures and
purposeful naming pass. UI reuses project typography/color/spacing/depth rather
than a new theme, with restrained reduced-motion-aware loading. Broader responsive,
keyboard and visual acceptance still belongs to phase 7.
