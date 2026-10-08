# Canonical email review

## Files reviewed

- Shared email parser/export/package manifest and auth parser unit tests.
- AuthService registration/login/OAuth/SAML email boundaries and conflict mapping.
- API auth, console invitation and host group membership email boundaries.
- DB bootstrap/manifest and `20261004030000_canonical_user_email/migration.sql`.
- Email API and migration integration suites, browser authentication fixtures.
- Dependency lockfile, authentication/evidence docs and migration operator guide.

## Overall assessment

APPROVE this canonical-email slice only. Full authentication and product release
remain blocked by the other tasks in the approved plan.

## Four-layer review

- Correctness: API and package callers share trim/ASCII/length/syntax/lowercase
  parsing; dots and plus tags remain significant. PostgreSQL's unique index wins
  concurrent registration, with an explicit conflict for losers. Direct writes
  cannot reintroduce casing/whitespace duplicates. The actual forward migration
  is tested for atomic failure, not a parallel reimplementation of its SQL.
- Security: canonical login keys prevent case/whitespace budget bypass. Reset
  targets the same principal, accepts only the current token once, and invalidates
  old sessions. Migration collisions never select a winning identity or merge
  accounts; IDs, password hashes and security versions are preserved.
- Performance: runtime lookups retain the existing unique email index. Migration
  scans/updates and validated DDL require maintenance downtime; no claim of an
  online migration is made. No extra per-request query loop was introduced.
- Maintainability: one shared parser serves all changed email boundaries, with
  explicit SQL invariants and operator guidance because Prisma cannot model CHECKs.
  Review caught unrelated optional Rollup/pg-cloudflare entries pruned by offline
  install; they were restored before re-review. Final lockfile diff contains only
  the two intentional importer dependencies; frozen offline lockfile validation
  and sequential root gates pass.

## Issues and boundaries

No unresolved critical/major finding within canonical email. The existing unsafe
provider-email linking/fabricated GitHub address in `apps/api/src/routers/auth.ts`
and `packages/auth/src/index.ts` is NOT approved or fixed by normalization; task
3.3.3 is next. This slice does not claim live mail delivery, verified IdP identity,
general membership authorization, or production database migration execution.

## Positive observations

The race regression originally created three differently cased copies of one
address; it now proves one account/session and two explicit conflicts across API
and package entry points. Migration regressions preserve all rows, including an
unrelated row, when preflight fails. Browser journeys assert canonical identity
as well as successful navigation.

## Verification

- Sequential root `pnpm typecheck`, `pnpm lint`, `pnpm test`: pass after review;
  unchanged tasks can use Turbo cache. One pre-existing network test stays skipped.
- Auth unit suite: 13 pass. API units: 99; web units: 38.
- Integration: 55 pass, including eight email and six migration tests.
- E2E TypeScript and all six real API/Next.js/Chromium tests: pass, including padded
  uppercase registration, uppercase login and canonical two-tab identity display.
- Fresh owned `flowmind_email_clean`: 16 migrations apply; Prisma reports no drift.
- Direct read-only checks reject non-ASCII regex input under the test database's
  `en_US.utf8` and `und-x-icu` collations; no locale defect was established.
- `git diff --check`: pass. No live IdP/SMTP, full production build or deployment claim.

## Philosophy checklist

Guards reject invalid boundary data early; parsing returns canonical trusted
values; mutation atomicity is enforced by database statements/transactions;
collisions fail explicitly instead of silently merging; names express intent.
