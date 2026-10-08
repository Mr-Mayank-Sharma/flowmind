# MFA vertical-slice review

## Files reviewed

- `packages/auth/src/{mfa,sessions,session-credentials,index}.ts` and password tests.
- `packages/db/prisma/schema.prisma` and `20261004020000_mfa_challenges/migration.sql`.
- `apps/api/src/routers/auth.ts`, `lib/browser-auth.ts` and real-DB MFA tests.
- Web authentication transport/provider/login, MFA settings and core tests.
- `e2e/auth.spec.ts` and the independent RFC 6238 fixture.

## Overall assessment

APPROVE the password-account MFA slice, not the full authentication/product release.

## Findings and corrections

- Correctness: security changes revoke old sessions and issue a new verified family
  in the same transaction, preserving the one-time recovery-code view. The browser
  retries only a pre-execution 401, refreshes under its existing lock, and rejects
  account changes while queued. Login now has one navigation owner, not a delayed
  timer plus competing redirects. Browser assertions wait for factor responses and
  verify database effects rather than treating navigation as authentication proof.
- Security: partial credentials cannot call user APIs or refresh. User-row locks
  serialize TOTP/recovery use and security changes; challenge-row locks serialize
  reuse. Failed-attempt updates commit, challenge expiry and authVersion are checked,
  and ordinary issuance cannot bypass MFA. New secrets are authenticated-encrypted;
  recovery/challenge values are hashed and never browser-persisted. Bcrypt inputs
  beyond 72 UTF-8 bytes fail rather than authenticate as a truncated prefix.
- Performance: indexed challenge/recovery lookups and bounded attempts are used.
  Password reauthentication holds a user lock during bounded bcrypt work; existing
  authenticated rate limiting applies. Record-retention cleanup remains pending.
- Maintainability: token issuance is internal and shared, eliminating circular MFA/
  session imports. Transport uses parsed unions; settings has explicit failure,
  loading, pending verification and one-time-code states rather than a fake QR image.

No unresolved critical/major issue was found within this bounded slice. SSO-only
reauthentication is deliberately denied until its provider-bound implementation;
email/OAuth/SAML/passkey work, login-session management UI, global rate-limit
identity, retained-record cleanup, chat-store isolation and active SSE invalidation
remain explicit release blockers in the main plan.

## Verification

- Sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`: pass; one pre-existing
  public-network test remains skipped, unchanged packages may use Turbo cache.
- E2E TypeScript: pass. Real-DB integration: 41 pass, including ten MFA tests.
- Normal real-stack browser suite: six pass. MFA journey verifies setup, expired
  access refresh, encrypted persistence, revoked access, TOTP, recovery one-use,
  incorrect-factor feedback, disable and subsequent password login, with no page errors.
- Three rapid repeated MFA journeys: two passed, the third hit the unchanged global
  200-request/IP/minute limit. Limits were not raised/disabled; normal suite passes.
- All 15 migrations replay on new disposable PostgreSQL `flowmind_mfa_clean`;
  Prisma reports no schema difference. Existing user data was not touched.

## Philosophy checklist

- Guards and parsed state: explicit input boundaries, purpose/expiry/ownership checks.
- Predictability and loud failure: transactional state changes and explicit errors;
  no partial-login success or swallowed verification failure.
- Readability: named session/challenge/factor operations and discriminated responses.
- UI: existing design tokens retained, bounded responsive forms, labeled inputs,
  inline errors, one-time-code acknowledgement and Lucide icons. Full typography,
  theme, reduced-motion and all-viewport redesign remains phase 7, not certified here.
