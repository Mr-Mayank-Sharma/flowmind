# Durable session and browser transport review

## Scope and assessment

APPROVE this implementation slice; not a product-release approval. Direct review
uses the user-authorized replacement for the unavailable Task reviewer.

Reviewed `packages/auth/src/{sessions,index,strategies/jwt}.ts`, the auth schema
and forward migration, API context/auth router/browser-auth/browser-security,
web API clients/AuthProvider/sidebar/middleware/redirect helper, and their unit,
database and browser tests. Existing MFA, IdP, tenant and stream-lifecycle gaps
remain explicit in phase 3 onwards, not implicitly approved by this review.

## Four-layer review

| Layer | Result |
| --- | --- |
| Correctness | Shared purpose-checked tokens and durable family state; rotation row lock and committed replay revocation; CAS password invalidation; cookie-path and E2E environment typing defects corrected during implementation. |
| Security | Hashed refresh secrets, live account-version checks, current principal projection, exact-origin/CSRF policy and native/browser separation. Login redirect validation added after review identified unsafe router destinations. |
| Performance | One indexed family lookup per authenticated request; no process-local revocation cache. Shared refresh promise/Web Lock avoids duplicate rotations. Auth-record retention cleanup remains future operational work. |
| Maintainability | Both web transports share one unbatched implementation. Boundary parsing replaces loose error casts. Test infrastructure owns separate databases and ports; no production inference fallback. |

## Findings and limits

No remaining blocking finding in this slice after the fixes above. Release
blockers remain in the existing wider authentication and tenant surfaces: MFA is
not enforced during login; IdP linking/state and passkey verification need task
3.3; host-client revocation is task 3.6; active-stream revocation and full
account-scoped chat stores are phase 4. Do not advertise those as repaired.

## Evidence

- Sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`: pass.
- E2E TypeScript check: pass after correcting parsed environment types.
- Real PostgreSQL/Redis API integration: 31 passed.
- Real API/Next.js/Chromium suite: five passed, including two-tab rotation.
- Fresh replay of 14 migrations: pass; Prisma diff: no difference detected.
- Production Secure flags are unit-tested, not a public HTTPS deployment test.

## Philosophy compliance

Guard clauses reject malformed/expired credentials before work; parsed purpose
claims and response contracts keep invalid states out of inner logic; durable
transaction boundaries make rotation and invalidation predictable; infrastructure
errors propagate instead of becoming authentication success; function names
describe their boundaries. Visual redesign is outside this transport slice.

Positive observations: replay revocation commits rather than being rolled back
with an exception, and browser tests verify database revocation instead of merely
checking a redirect. The existing unrelated infrastructure was not modified.
