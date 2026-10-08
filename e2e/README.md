# Isolated integration verification

Run from the repository root. Docker Compose uses its own project, volumes and
loopback-only ports; do not substitute an existing application's database.
Credentials in `.env.example` are public, test-only values, not production secrets.

```sh
docker compose -f infra/compose/integration.yml up -d --wait
set -a
. ./e2e/.env.example
set +a
pnpm --filter @flowmind/db exec prisma migrate deploy
pnpm --filter @flowmind/db exec prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
```

The diff exits with status 2 when migrations do not match the schema; do not use
`db push` to conceal drift. Add reviewed forward migrations and repeat deployment
and comparison on a fresh disposable database. Never rewrite applied migrations.

Verify the complete migration history independently:

```sh
pnpm test:migrations
```

This command reads the checked-in public test configuration, refuses any database
other than the exact owned loopback database, and ignores the caller's
`DATABASE_URL`. It creates a uniquely named empty schema, deploys all migrations,
compares that schema with Prisma, and drops only its own schema in `finally`.
It never resets the existing database. All 22 migrations replay with no schema
difference; the focused legacy-row tests below separately check SQL invariants.

Optional vector infrastructure:

```sh
docker compose -f infra/compose/integration.yml --profile vectors up -d --wait
```

## Real browser tests

After starting the isolated services and applying migrations:

```sh
pnpm exec playwright install chromium
pnpm test:e2e
```

Playwright loads `.env.example`, starts the real API on 53001 and Next.js on
53000, and stops those processes afterwards. It refuses to reuse an existing
server. Tests create unique accounts and delete only their own records. The
authentication journeys register padded uppercase email addresses, assert
canonical responses, and cover uppercase UI login, HttpOnly refresh rotation after reload,
concurrent refresh across two tabs, persisted revocation and logout. Authenticator
enrollment (including expired access), TOTP/recovery login, one-use recovery
denial and password-plus-factor disable are exercised through the UI. Health and
authenticated metrics checks are included. This is not yet a full product-flow
suite or proof of production-container readiness.

All 40 browser tests pass in the current full provider-isolation rerun (21.7
minutes, one worker, zero retries). The existing 32 authentication journeys are
three password/MFA auth,
three health/login-page/metrics, fifteen OAuth, nine SAML and two password-passkey
journeys. The malformed-query/repeated-fragment SAML cleanup regression also
passes in isolation. Eight additional provider journeys cover real owned
encrypted key save/rotate/remove/reload and another account; controlled draft,
visibility and cancellation clearing; unreadable/setup/source labels; failed
save/status; stale account responses; cancellation during saved-key refresh;
and explicit provider/model chat selection with no paid default. Operator-source
UI uses an explicit response fixture; chat-send is intercepted before paid
generation. These are bounded results, not full product or live-provider
acceptance. See `docs/development/provider-credentials.md` for the policy and
in-flight/cancellation limits.
`api-bootstrap.ts` installs `oauth-http-fixture.ts` only in the test API process,
then imports the real server. It refuses any environment other than the exact
owned test database, web URL and `NODE_ENV=test`; no production fixture switch
or bypass route exists. Google/GitHub authorization pages are intercepted by
Playwright and return through an explicit fixture link to the real callback.
API-side fixtures validate client credentials, redirect, code one-use and S256
PKCE before returning provider profiles. Unexpected external requests fail.
Both provider journeys exercise database identity, refresh/logout/replay; other
cases cover local MFA, missing cookies, denial, wrong PKCE and unsafe redirects.
Settings journeys cover independent-password Google linking and exact same-owner
GitHub legacy recovery, expired-access refresh at callback, all-old-session
revocation and subsequent provider login. Provider-only journeys cover Google
and GitHub MFA enrollment/disable with expired-access refresh, single-use local
proof, memory-only setup/recovery material, wrong-source denial and source-then-
target linking. The two-provider journey observes URL and durable attempt state
before the target callback; it does not read a discarded cross-site response body.
Provider-only passkey journeys prove the exact Google/GitHub source, keep options
in memory, require an explicit device gesture, reject a wrong-source removal,
and replace old sessions only after the bound operation succeeds.
This does not establish live consent, provider PKCE support or HTTP-redirect
behavior; an earlier synthetic 302 fixture was flaky, not a verified provider bug.

Organization journeys generate real signed RSA assertions and post them through
the actual cross-site form ACS. They exercise the cookie-bound fragment callback,
refresh/logout/replay, missing binding, expiry, signed wrong recipient, malformed
URL stripping (including repeated same-document fragment navigation), no email-only merge, owner configuration, independent linking,
stable-subject login and local MFA. Public configuration is a test fixture, not
live IdP metadata or interoperability evidence.

Passkey journeys use Chromium's resident, user-verifying CTAP2 virtual
authenticator through the real browser create/get APIs. They cover password and
provider-only enrollment/removal, username-less login, missing browser binding,
local MFA with no partial-login session, owned credentials and session replacement.
This is not physical-device, vendor-attestation or cross-browser evidence.

All browser contexts share the loopback IP and the real 200-request/minute global
budget. `fixtures.ts` checks the advertised remaining/reset headers before each
journey and waits for reset when fewer than 150 requests remain. Its separate
70-second setup timeout does not increase journey timeouts or enable retries.
The real FREE-tier 60-request/user/minute limit also remains unchanged. Identical
concurrent private authentication reads share only an account/token/epoch-bound
in-flight promise; settled responses are not cached. No budget override, counter
reset or bypass header is used. OAuth, SAML and passkey failures attach
sanitized request paths/statuses, never query strings, headers or request bodies.
Rate-limit identity semantics remain a separate product repair.

Run the repository gates independently of integration tests:

```sh
pnpm typecheck
pnpm lint
pnpm test
```

For an uncached audit, use `pnpm typecheck --force`, `pnpm lint --force` and
`pnpm run test --force` sequentially. The explicit `run` is needed because pnpm's
`test` shorthand rejects `--force`. Latest uncached gate: 26 typecheck, three
lint and 15 test tasks; API 246, web 101, LLM router 100, pipeline 124 plus its
existing public-network skip, MCP 46 and auth 67. E2E TypeScript is separate:
`pnpm exec tsc --noEmit --project e2e/tsconfig.json`.

Stop this stack without touching other containers:

```sh
docker compose -f infra/compose/integration.yml --profile vectors down
```

Append `--volumes` only when intentionally deleting this disposable stack's data.
Contract fixtures do not establish that live AI providers, OAuth, billing, SMTP
or channels work; report those checks separately.

## Real database API tests

Run `pnpm test:integration` after applying migrations to the isolated stack. The suite loads this directory's public test-only `.env.example`, requires Redis and PostgreSQL, creates uniquely named users in separate organizations, and removes only its own records. It does not use an existing `DATABASE_URL` or reset the database.

The base authentication tests exercise the real tRPC HTTP adapter, authentication context, routers and Prisma through Fastify injection. Added provider bridge tests also exercise bounded normalized streams and real Python-process/owned-loopback API dispatch. Neither establishes full production stream gateways, production bootstrap, browser behavior, external providers or deployment. Those require their separate suites. Provider fixtures live in test-only modules and never serve as application fallbacks.

Current suite: 245 passing tests across 13 files. The earlier 210 authentication
and foundation cases include 76 OAuth cases, 50 SAML cases,
29 passkey cases, eight email
identity/concurrency cases and six forward-migration cases. Migration tests create uniquely named schemas
inside the disposable database, execute the actual migration SQL against legacy
rows, and delete only those schemas. Collision and unsupported-address cases
assert rollback without partial edits. Reset tests spy on mail delivery; this is
not SMTP evidence. SAML tests use real signatures against the installed
verification libraries; passkey tests use real ES256 registration/assertion
fixtures against stored server-owned keys. Binding, origin/RP, one-use, signature,
session/version, counter races, legacy refusal and local-factor enforcement are
tested without bypasses. All 22 migrations also replay on a fresh disposable
schema with no Prisma schema difference. Provider HTTP and cryptographic fixtures
are not live IdP or physical-device evidence.

The additional 35 cases are 15 provider credential/adaptor cases, 11
pipeline/MCP-media cases, four internal inference bridge cases and five real
Python-process/loopback/API cases. They inspect actual offline upstream headers
for distinct encrypted owners, rotation/removal between dispatches, strict
targets, fallback/corruption denials, current cron identity and API recreation.
They do not spend provider credits, prove remote media rendering or certify
deployed private/TLS transport.

## Separate Python and observability gates

In `packages/agent-runtime`, run `python -m pytest tests -q` with the project's
Python test dependencies installed. `tests/conftest.py` strips inherited
credential/service configuration, loads only public owned test values and
installs an external-HTTP-denying transport. Latest result: 84 passed, 28
existing non-failing deprecation warnings. Root TypeScript tests do not run this
gate. Unit/bridge tests are not real uvicorn startup or production containers.

The root API test suite includes eight actual Pino/isolated Sentry SDK cases:
four adapters times 401/500, completion and stream, fixed safe category/status
and no echoed fixture secret or upstream URL in logs/envelopes. Sentry uses an
offline transport and fake DSN; configured external event delivery is unverified.
