# Authentication session contract

The durable-session migration is `20261004010000_durable_auth_sessions`. Deploy
migrations before starting this API version. Existing untyped API JWTs and older
package tokens without a session ID are deliberately rejected: users must sign in
again. Host-client credentials are separate principals, not user access tokens.

## Tokens and persistence

- Access tokens use HS256, issuer `flowmind`, audience `flowmind-api`, type
  `access`, subject `sub` and session ID `sid`, with a maximum 15-minute lifetime.
  Every authenticated API request and new SSE connection checks the durable
  session, account security version, revocation and expiry. Role/tier claims from
  tokens are not trusted as current authorization.
- Refresh credentials are opaque random `identifier.secret` values, not JWTs.
  Only SHA-256 hashes are stored. A login creates a session family with a fixed
  seven-day lifetime; rotation does not extend that lifetime.
- Refresh acquires a PostgreSQL row lock on the family, consumes one credential,
  and inserts its replacement in one transaction. A verified reused credential
  revokes the entire family, including its access tokens. Incorrect guesses do
  not revoke a family. Other independent login sessions are unaffected.
- Concurrent use of the same refresh credential is treated as replay: one request
  can rotate, but the other revokes that family. Clients must serialize refreshes
  and store the replacement before another request. Do not retry a refresh whose
  response was lost; require a fresh login rather than reuse a consumed credential.
- Logout revokes the authenticated family without resource-quota checks. Password
  changes and successful one-use resets increment the account security version
  and revoke all families transactionally, including protection against a login
  that verified an old password concurrently. Account deletion cascades sessions
  and their refresh history.
- Consumed hashes remain until their family is deleted, so replay remains
  detectable for that family's lifetime. Expired records are not used for access;
  a scheduled retention cleanup is not implemented yet.

`@flowmind/auth` and the API share the implementation in `packages/auth/src/sessions.ts`.
`AuthService.generateTokens`, `refreshAccessToken`, `verifyToken` and `revokeToken`
are asynchronous. Generation takes `{ sub, authVersion }` from the authenticated
database user, not untrusted client input. Verification returns a current principal
and session ID, not a decoded unchecked JWT. The Passport strategy uses the same
claims/session checks.

## Browser and native transport

Browser authentication requires an exact `APP_URL` Origin and the custom
`X-FlowMind-Client: browser` header. The API rejects untrusted origins before
routing, including lookalike prefixes. Browser login/refresh returns only the
short-lived access token and public user fields; the refresh credential is a
host-only `flowmind_refresh_v2` HttpOnly cookie scoped to `/trpc`, SameSite=Lax,
and Secure in production. Production `APP_URL` requires HTTPS. Deploy the web
and API on the same site; unrelated cross-site domains are not supported by this
cookie policy. Authentication responses are not cacheable.

Native clients omit Origin, browser headers and cookies and receive the rotating
refresh credential in JSON. They must securely persist every replacement.
Browser callers cannot select this native response mode by omitting the custom
header. Cookie-only refresh/logout without the trusted Origin and custom header
is denied; duplicate refresh cookies are rejected rather than guessed.

Both web API clients use one unbatched authenticated transport and one refresh
promise. Web Locks serialize login, refresh and logout across same-origin tabs;
HTTPS and a browser supporting Web Locks are required. A delayed 401 reuses a
new access token rather than rotating again. Mixed batched operations are not
retried, avoiding replay of a mutation that already succeeded. Account changes
invalidate pending retries and clear account caches. Logout waits for server
revocation; network failure is displayed instead of falsely reporting success.
Repeated already-signed-out failures do not dispatch another account-change event.
Logout navigates once, and provider/organization settings do not reload private
queries after authentication has been cleared. A stale second 401 cannot clear
a newer replacement session.

Identical concurrent reads of the current user, MFA status, passkeys, linked
providers and SAML organizations share only their in-flight promise. The flight
is bound to the current token, cached account ID and authentication epoch;
logout, account changes and token replacement cannot join an older flight.
Successes and failures are not cached after settlement. Mutations, proofs and
refreshes are not deduplicated by this read helper. This removes React effect
replay's redundant private reads without changing API rate or quota limits.

The JavaScript-readable `flowmind_session` cookie is only a routing hint so an
expired access token can be refreshed after reload. Neither it nor cached user
fields authorize API access. Login redirects are restricted to internal paths.

## Current evidence and remaining work

`pnpm test:integration` uses real PostgreSQL/Redis and the tRPC HTTP adapter to test
token purpose, rotation/replay/concurrency, logout, password change/reset, expiry,
deleted accounts, distinct principals, browser/native separation, exact-origin
CSRF checks, ambiguous cookies, MFA, canonical email, verified OAuth, signed SAML
and server-owned passkeys. All 210 integration tests pass, including 76 OAuth,
50 SAML and 29 passkey cases. Unit tests cover production cookie flags, HTTPS
configuration, redirect validation, bcrypt's 72-byte boundary and browser
session/read concurrency. The root typecheck, lint, tests and E2E TypeScript pass
after the callback cleanup repair; the web suite has 85 passing tests. All 22
migrations replay on an empty disposable PostgreSQL schema with no Prisma drift.

The full post-repair real-stack Playwright run passes all 32 tests, including the
malformed-query/repeated-fragment SAML callback regression. The suite includes UI
login/reload/rotation/logout, concurrent refresh across two tabs, authenticator enrollment,
TOTP/recovery login and disable, fifteen OAuth journeys, nine SAML journeys,
two password-passkey journeys and three health/login-page/metrics checks.
Authentication fixtures register padded uppercase addresses and sign in with
uppercase addresses, asserting canonical responses and the same account.
Provider HTTP and signed IdP responses are test-only fixtures; passkeys use a
Chromium virtual authenticator. These results do not establish live IdP or
physical-device interoperability, account isolation across all product stores,
live SSE disconnect, production-container or full process-restart correctness.
Those remain separate approved tasks; this is not whole-product completion.
The bounded source and verification assessment is recorded in
`thoughts/shared/designs/2026-10-06-saml-passkey-review.md`.

## Canonical account email

`@flowmind/shared` exports `emailSchema`: trim surrounding whitespace, require a
valid visible-ASCII email of at most 254 characters, then lowercase the complete
address. Local parts are deliberately case-insensitive account identifiers.
Dots and plus tags remain significant; there is no provider-specific alias
mapping, Unicode case folding or implicit merging of accounts.

Registration, password login/reset, organization/group invitations, bootstrap
and shared authentication entry points use this parser. Login-attempt keys use
the parsed address, so casing and surrounding whitespace cannot create a fresh
attempt budget. Concurrent registration is arbitrated by PostgreSQL's existing
unique email index; losers receive an explicit conflict rather than duplicate
accounts or a generic server error. Concurrent reset requests address the same
user; only the latest stored token is accepted and it can be consumed once.

Deploy `20261004030000_canonical_user_email` during a maintenance window before
starting this version. The atomic migration normalizes legacy ASCII case/edge
whitespace, refuses collisions without changing any accounts, and adds a CHECK
constraint rejecting noncanonical direct writes. It does not merge identities or
change IDs, password hashes or security versions. The SQL constraint protects
canonical representation, not full email syntax; boundary parsing provides the
latter. Prisma's schema format does not represent this CHECK, so a clean drift
comparison alone does not prove the invariant. See the preflight and recovery
procedure in `packages/db/prisma/migrations/CANONICAL_EMAIL.md`.

The eight email API tests and six migration tests use disposable PostgreSQL.
Reset mail is captured at the mailer boundary, not delivered to a live mailbox;
SMTP/browser reset verification remains pending. Email normalization does not
fix or certify OAuth/SAML identity verification and account linking.

## Authenticator and recovery contract

Deploy `20261004020000_mfa_challenges` before enabling this version. Password
authentication for an MFA-enabled user returns only `mfaRequired`, a random
five-minute `challengeToken` and `expiresAt`. The challenge is stored as a hash,
bound to the account security version, and is neither an access nor a refresh
credential. It stays in component memory in the browser. `auth.completeMfa`
atomically consumes a valid challenge and factor before issuing a session.
The shared package's ordinary session issuer also refuses MFA-enabled accounts.

An authenticator uses SHA-1, six digits and a 30-second period, accepting one
adjacent time step. A successfully used step cannot be reused, including across
different challenges or concurrent requests. Ten random 128-bit recovery codes
are issued once at enrollment; only user-bound hashes persist. Each code can be
consumed once instead of a TOTP. Five failed factor attempts impose a durable
15-minute account lock across challenges; each challenge also has five attempts.

For password accounts, setup requires the current password and stores a ten-minute pending secret
without disabling an existing authenticator. Confirm requires the password and
a valid setup TOTP; disable requires the password and an unused factor. Both
increment the security version, revoke every old family and issue a new family
only to the just-verified caller, atomically. Recovery codes remain visible in
memory until the user acknowledges saving them. Expired access during a security
mutation refreshes once under the existing browser lock, never a nested lock;
queued changes cannot run under another account.

New secrets use AES-256-GCM with a per-user authenticated context and the configured
`ENCRYPTION_KEY`. Protect and back up this key; changing it without a deliberate
reencryption process makes existing encrypted secrets unusable. Existing base32
secrets are readable for compatibility and encrypted after successful TOTP use.
Secrets, challenges and recovery codes must not enter logs or persistent browser
storage. Password accounts cannot downgrade to provider-only confirmation.
Google/GitHub-only accounts use the separately described bound provider proof;
an account without an independently verified method remains denied.

Real-DB tests cover expiry/version invalidation, committed failed-attempt counters,
concurrent challenge/TOTP/recovery consumption, encrypted storage, legacy upgrade,
session replacement, no partial-login credentials and the shared issuer guard.
The browser journey includes expired-access refresh during enrollment, incorrect
factor feedback, recovery use and denial of a consumed recovery code on disable.
Rapid repeat runs can hit the unchanged global 200-request/IP/minute limiter;
limits were not disabled or raised to obtain the passing normal suite. Rate-limit
identity and quota behavior still require the separate authorization task.

## Google and GitHub browser login

Deploy `20261005000000_oauth_attempts` before starting this version. Configure
`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, or `GITHUB_CLIENT_ID` and
`GITHUB_CLIENT_SECRET`, in the API environment. A provider is advertised only
when both values exist. Register the exact web callback URLs with each provider:

- Google: `<APP_URL origin>/auth/callback/google`
- GitHub: `<APP_URL origin>/auth/callback/github`

These replace the old undifferentiated `/auth/callback` URL. Production `APP_URL`
must use HTTPS; the API and web must be same-site for browser cookies. OAuth in
this slice is browser-only, not a native-client authentication contract.

`auth.ssoUrl` is now a POST mutation requiring the trusted Origin and browser
header. It creates a ten-minute PostgreSQL attempt containing only hashes of a
random state and PKCE verifier, the provider and fixed redirect URI. A per-attempt
HttpOnly, SameSite=Lax cookie holds the verifier, scoped to
`/trpc/auth.ssoCallback`, host-only and Secure in production. Multiple attempts
have distinct cookie names. The callback atomically consumes an unused,
unexpired attempt matching both hashes, provider and redirect before any provider
request. Missing, wrong or duplicate binding cookies are denied without consuming
a valid attempt. Denial and exchange failures consume the attempt; start again
rather than retry its code. There is no process-memory state fallback.

The API exchanges the code with S256 PKCE at fixed provider endpoints, with a
shared ten-second deadline, no HTTP redirects and bounded response bodies.
Google requires a stable subject and `email_verified === true`. GitHub requires
a positive numeric subject and exactly one verified primary email from its
authenticated email endpoint, never a fabricated address or public profile
email. Both use the canonical account-email parser. The shared
`AuthService.oauth2Login` takes `{ provider, code, redirectUri, codeVerifier }`;
it no longer accepts a caller-supplied identity profile.

Returning users are identified by verified provider subject, not current email.
New identities create a user and account atomically. Matching an existing local
email produces a conflict, never an implicit link or account merge. Provider
access/refresh/ID tokens are not stored for these new logins. An existing
`Account` with `verifiedAt = NULL` is deliberately refused, even if its email
matches: old links were not trustworthy. Do not backfill this timestamp or
delete account ownership to make login succeed. Password-authenticated linking
and same-owner recovery are available as described below. Existing legacy token
columns were not cleared or remotely revoked by the login migration.

The callback strips its query before exchange, sends no referrer, is noncacheable
and handles duplicate React effects with one exchange promise. Browser storage
holds only a sanitized internal return path and a nonsecret purpose hint, removed
on use; neither authorizes the callback. OAuth still requires
the local MFA challenge when enabled; no ordinary credential is issued before
factor completion. Challenges stay in component memory. Reloading a stripped
callback requires restarting sign-in rather than replaying secrets.

The 76 OAuth API tests cover real database state/concurrency, production cookies,
verified profiles, malformed/oversized responses, legacy refusal, no email
linking, explicit linking/session replacement, provider-only passkey operations
and local MFA. Concurrent provisioning retrieves a winner only by the exact
verified provider subject; an email conflict or unverified subject never links
accounts. The browser journeys
cover both providers, refresh, logout, replay, MFA, missing binding, denial,
invalid PKCE, safe navigation, Google linking, same-owner GitHub legacy recovery,
provider-only MFA enrollment/disable, two-provider linking and wrong-source denial.
Google/GitHub passkey journeys also require source proof and an explicit device
gesture, reject a wrong-source removal and verify atomic session replacement.
Only provider HTTP responses are fixtures, installed by `e2e/api-bootstrap.ts`;
they are not application fallbacks. The simulated provider page returns through
an explicit link; its attempted synthetic 302 navigation was flaky and is not
passing evidence for live redirects. No live credentials, consent, provider
PKCE support or provider-enforced fresh authentication were verified. Attempt retention,
cookie-pressure limits and operation-specific rate limits remain pending.

## Explicit provider linking and legacy recovery

Deploy `20261005010000_oauth_link_binding`. In Settings → Security, a password
account can link Google/GitHub after confirming its current password and an unused
authenticator/recovery code when MFA is enabled. The durable attempt binds the
link purpose, initiating session family and account security version. A different
family, even for the same user, cannot complete it. Provider exchange occurs
outside database locks; ownership, expiry, revocation and version are rechecked
under locks before any identity change.

Only an unclaimed provider identity or that user's exact unverified legacy
identity can be linked. Another user's identity is never transferred, matching
emails never merge users, and linking does not change the local email. Successful
linking/recovery increments the security version, revokes every prior session
and creates a replacement family for the verified browser in one transaction.

Legacy recovery clears the recovered row's obsolete access/refresh/ID token
columns locally. This is not remote provider-grant revocation; operators must
review obsolete grants separately. A provider-only legacy account with no
independently verified method remains denied; do not backfill `verifiedAt` or
delete ownership as a recovery shortcut.

A missing/expired access token receives 401 before consuming a link callback, so
the browser may refresh once under its existing auth lock. Invalid state or
provider identity receives 403, conflicts 409, and unavailable configuration 412;
these must not trigger automatic callback replay. A failed/denied exchange is
consumed and requires restarting from settings.

## Provider-only security confirmation

Deploy `20261005020000_provider_security_confirmation`. A passwordless account
with an already verified Google/GitHub identity can start an operation-specific
confirmation from Settings → Security. When local MFA is enabled, initiation
also consumes an unused authenticator/recovery factor. Failed factors persist
their counters and lockout; a used factor cannot authorize another operation.

Each ten-minute request binds the action, original session family, security
version and verified source account. The callback must prove that exact provider
subject, not merely the same email, then rechecks revocation, expiry, version,
passwordless status and source ownership under locks. Changing an action in the
callback cannot change the stored operation. Wrong state, family or provider
proof fails closed; it is not a reusable authorization grant.

- Enrollment creates a separate ten-minute, one-use setup bound to the same
  family/version/source identity. Its random token is hashed in PostgreSQL and
  the TOTP secret is encrypted. No new ordinary credentials are issued yet.
  Final confirmation requires the setup token and valid new TOTP, rechecks all
  bindings, enables MFA, replaces every old session and returns recovery codes
  atomically. Tokens, setup secrets and recovery codes stay in component memory;
  reload discards the visible setup. Used/expired records await lifecycle cleanup.
- Disable completes only the stored disable operation after source proof and
  the already-consumed local factor, atomically replacing all prior sessions.
- Linking starts a second ten-minute, target-provider-specific link attempt
  after source confirmation. That attempt retains the source identity/family/
  version binding and requires independent target proof. The final transaction
  follows the same no-merge, exact-owner legacy and session replacement rules.

Missing access can refresh once before callback consumption or final enrollment,
under the existing browser lock. Invalid bound/provider proof is 403, not a 401
that would replay consumed state. A legacy-only identity is not promoted by this
path, and password accounts must continue to prove their current password.

An existing provider session can satisfy the provider step without entering fresh
credentials. Google explicitly does not support account reauthentication requests;
account selection/consent is not password freshness. The approved policy accepts
that an attacker controlling both sessions could confirm initial enrollment when
no independent local factor exists. See
`thoughts/shared/designs/2026-10-05-sso-security-assurance.md` for the primary
documentation and explicit policy decision, and `2026-10-05-sso-security-review.md`
alongside it for the original bounded review. Provider-only passkey operations
use the same accepted assurance policy, with the additional device proof below.

## Organization SAML contract

Deploy `20261005030000_durable_saml_proof`. Organization owners configure the
IdP entity ID, HTTPS redirect-binding sign-in URL, public RSA signing certificate
and attribute names in Settings → Security. Never supply a private key. The
certificate must be currently valid and use at least 2048-bit RSA. The owner UI
provides the organization ID, SP entity ID, ACS URL and metadata URL. Ordinary
members cannot view or change the IdP configuration. Public SP metadata exposes
SP endpoints, not the IdP certificate or private configuration.

This deliberately bounded profile requires a signed response and a signed,
unencrypted assertion, RSA-SHA256 or RSA-SHA512 signatures, a single assertion,
and a stable nontransient NameID. Requests ask for persistent NameID. IdP setups
that send only an assertion signature, encrypted assertions or transient NameID
are not supported by this contract. Configure the IdP's audience, destination
and recipient to the exact displayed SP entity ID and ACS URL, and map exactly
one canonical email and, optionally, one display-name value. Keep both servers' clocks accurate:
assertion validity is bounded to five minutes with 30 seconds of clock skew.

`auth.samlLogin` creates a ten-minute PostgreSQL request with random hashed state,
browser binding, request ID, organization and configuration hash. Linking also
binds the initiating session family and security version. The public form POST
at `/auth/saml/acs` stages a size-bounded encrypted response; it does not
authenticate a user. AES-256-GCM binds the ciphertext to its attempt. A 303
redirect carries a short-lived handoff only in the web callback fragment.
The cookie-bound callback must complete within 90 seconds and before the
original request expires. Its HttpOnly, SameSite=Lax binding cookie is scoped
to `/trpc/auth.samlCallback`, Secure in production. The cross-site form exception
is restricted to this exact ACS method, path and content type; it is not a
general Origin bypass.

The callback strips query/fragment data before parsing, including malformed
callbacks. Later same-document fragment changes are stripped and require
restarting rather than accepting a second proof in the mounted callback.
It sends no referrer and performs one exchange under React effect replay.
Atomic one-use consumption clears staged ciphertext before XML signature
verification. Strict parsing rejects DTD/entities, duplicate IDs, wrapping,
unexpected signature transforms, extra assertions and invalid UTF-8. Response
and assertion issuer, signatures, request correlation, audience, destination,
recipient and validity must all match the stored request and current owner
configuration. Changing configuration invalidates pending requests; there is
no process-memory request-cache fallback.

Identity ownership uses the organization and complete stable NameID identity,
including qualifiers, never email alone. A new identity can provision a member
only when its canonical email is unclaimed. An existing local email is a
conflict, not an implicit link. Returning identity email changes do not switch
accounts. An existing member can link after independent current-password proof
and an unused local factor when MFA is enabled. Ownership/configuration and the
original session/version are rechecked under locks; linking atomically replaces
all prior sessions. Additional SAML linking for passwordless accounts remains
unsupported, not silently authorized by the incoming SAML assertion.

Organization login preserves FlowMind MFA and returns only a memory-held local
challenge until an unused factor completes. No assertion or handoff enters
persistent browser storage. `ENCRYPTION_KEY` must remain stable to complete
pending encrypted handoffs. Used/expired requests and cookie pressure still
require lifecycle cleanup; local signed fixtures are not live IdP evidence.

## Passkey contract

Deploy `20261005040000_webauthn_contracts` and
`20261006000000_provider_passkey_confirmation`. Credentials and challenges use
normalized PostgreSQL records. Legacy `User.webauthnCredentials` JSON and
`webauthnChallenge` fields are not trusted or imported; users must independently
reenroll. Public credential status never exposes public keys, credential IDs,
user handles or counters.

Set `APP_URL` to the exact web origin and `RP_ID` to its exact hostname, without
a scheme, port or path. Production requires HTTPS. Development HTTP is allowed
only for `localhost`, not an IP address. Changing the RP hostname prevents
existing passkeys from authenticating there. Enrollment requires a discoverable
resident key and user verification, using `attestation: none`; no hardware-vendor
attestation or device trust claim is made.

Every ceremony has a random five-minute, one-use challenge and an independent
HttpOnly, SameSite=Lax browser-binding cookie scoped to `/trpc`, Secure in
production. Only the binding verifier's hash persists server-side. Registration additionally binds
the authenticated user, original session family and security version. Password
accounts prove their current password and an unused factor when local MFA is
enabled. Google/GitHub-only accounts prove their exact existing verified source
identity under the accepted provider-session policy, with an unused local factor
when enabled. The returned options stay in component memory, and the user must
explicitly choose Continue with device; callback loading never starts a device
ceremony automatically. Final registration rechecks the family/version/source
binding and atomically replaces all old sessions.

Authentication is username-less and verifies only a stored server-owned key.
Strict canonical base64url schemas and size bounds precede verification of the
ceremony type, challenge, exact web origin, RP hash, user presence/verification,
signature and exact stored user handle. Cross-origin/frame ceremonies are
refused. Successful counters update by compare-and-swap; nonzero counters must
advance. Zero-counter synchronized passkeys may use separate fresh challenges,
but a challenge can never authenticate twice. Account version, key ownership
and counters are rechecked transactionally before authentication succeeds.

Local MFA remains required after a valid passkey assertion when enabled; no
ordinary access token, refresh cookie or new session exists before the factor
completes. Removal requires independent password-plus-factor proof or an
operation-specific provider confirmation bound to the exact owned credential,
family, version and source identity. Successful removal replaces all old
sessions and never disables the authenticator. Missing access can refresh once
before proof consumption; failed identity/device proof requires restarting.

Authentication option and verification endpoints each retain a 30-request/IP/
15-minute budget, in addition to the unchanged global and authenticated-user
limits. Challenges, passkey assertions and binding cookies must not enter logs
or persistent browser storage. Expired challenge cleanup, cookie-pressure
controls, physical-device and cross-browser verification remain separate work.
