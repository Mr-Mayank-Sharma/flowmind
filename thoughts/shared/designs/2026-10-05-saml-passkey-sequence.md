# SAML and passkey completion sequence

Status: research and execution breakdown of approved task 3.3.4; not implementation or verification evidence.

## Confirmed source defects

- `packages/auth/src/index.ts:153–192` resolves SAML users by email and ignores NameID. An organization-controlled IdP must not acquire an unrelated existing local identity by asserting its email.
- `packages/auth/src/strategies/saml.ts:92–134` creates a new SAML instance for each operation without durable request correlation. `auth.samlLogin` generates an unstored RelayState; the advertised ACS and metadata routes do not exist in the web app. Callback errors expose raw library messages.
- `packages/auth/package.json` uses deprecated `passport-saml` 3.x. The upstream signature-verification advisory fixes processing of unauthenticated assertion content in Node-SAML 5.1.0; the replacement must use the maintained library and verified assertion contents, not hand-rolled XML signature checks.
- `packages/auth/src/index.ts:224–316` stores one unexpired, unscoped registration challenge in User JSON; login options do not persist a challenge. Login verification trusts caller-supplied challenge, public key and counter. API exposes registration without independent security confirmation; no passkey UI or login API completes the journey.

## Evidence sources and version boundaries

- [Node-SAML signature-verification advisory](https://github.com/node-saml/node-saml/security/advisories/GHSA-4mxg-3p6v-xgq3): affected versions below 5.1.0; patched 5.1.0. Fetched with Tavily, not an executed IdP test.
- [Node-SAML v5.1.0 documentation](https://github.com/node-saml/node-saml/tree/v5.1.0): explicitly configure `validateInResponseTo: "always"`, durable request correlation, `wantAssertionsSigned`, `wantAuthnResponseSigned`, audience, issuer, callback, assertion age and clock skew. Registry inspection reports 5.1.0 and Node >=18, compatible with the current API target.
- Current upstream master has additional explanations and future-major changes; do not assume those changes exist in 5.1.0. Read the installed version's implementation before relying on destination, recipient or signed-profile behavior.
- Installed SimpleWebAuthn v10 declarations and implementation require server-owned `expectedChallenge`, `expectedOrigin`, `expectedRPID` and `authenticator`. Verification checks UP/UV and counter monotonicity (except authenticators reporting zero). The app must supply stored data, persist counters, bind user handles and arbitrate races. Current v14 requires Node >=20; do not silently change the project's deployment baseline merely to copy current examples.

## Execution order

### A. SAML protocol and identity boundary

1. Replace the deprecated direct SAML dependency with maintained Node-SAML; parse bounded organization configuration and certificates at the boundary. Configure exact SP issuer/audience and ACS URL, exact IdP issuer, signed response and assertion requirements, finite time bounds and mandatory request correlation. No IdP metadata fetching or network access based on untrusted XML.
2. Add forward-migrated durable organization/configuration-bound requests, one-use browser binding and response handoff. Never use process-local request-cache fallback. Authentication must be SP initiated; unsolicited IdP responses are denied.
3. Build a real HTTP-POST ACS. Cross-site IdP form posts cannot depend on SameSite=Lax cookies being present. Accept a bounded protocol-specific form, stage its assertion encrypted for a short lifetime, and redirect with only an opaque one-use continuation ticket to a no-store web callback. The trusted-origin API completion then requires the original HttpOnly browser binding and consumes the request before validation. The ACS must never issue credentials itself or relax the origin policy for ordinary API routes. Verify exact route/method/content-type handling and payload limits.
4. Resolve a verified subject by organization, configured issuer and exact signed NameID identity, never email. New identities may provision a new member atomically; an existing email conflicts rather than merging. Membership removal must deny a mapped identity instead of silently restoring membership. Do not infer trustworthy legacy mappings from existing email-only users. An existing account needs independent confirmation before a new identity can be attached; retain explicit recovery restrictions where that proof is unavailable.
5. Route successful proof through durable sessions and the existing local MFA challenge. Connect organization sign-in, owner configuration/metadata and callback errors to real UI state. Metadata must advertise existing routes only. Configuration changes invalidate pending requests.
6. Test real signed assertions against the real library: altered signature/content, wrong organization/issuer/audience/request/recipient/destination, missing/expired conditions, duplicate/wrapped assertions, replay/concurrency, state/cookie binding, email collisions, membership removal and local MFA. Exercise a test-only IdP form POST through the actual browser/ACS, not a production authentication bypass. Record live IdP configuration separately.

### B. Passkey protocol and credential lifecycle

1. Add durable purpose-bound, expiring one-use challenges and globally unique server-owned credential records. Retain legacy JSON for controlled recovery, but never automatically trust credentials created through the old contract. Store binary public keys, user ownership/handle, RP ID, backup/device metadata and a counter representation that supports the full unsigned 32-bit WebAuthn range.
2. Require exact configured secure origin/RP ID, user presence and user verification. Parse bounded registration/authentication JSON; reject cross-origin ceremonies and caller-injected key/challenge/counter fields. The credential lookup, not caller user ID, determines the login principal. Validate any returned user handle against its owner.
3. Enrollment is a security change: current password plus unused local factor when enabled, or the already approved operation-specific verified-provider confirmation for passwordless users. Bind registration to that session/version and recheck after the authenticator ceremony. Credential changes atomically increment the security version and replace sessions. No generic reusable security grant.
4. Login consumes a browser-bound challenge, verifies with the persisted key/counter and atomically updates credential use. Serialize or compare-and-swap counter changes; zero-counter synced credentials still require one-use challenges. Preserve the existing local MFA policy rather than silently treating passkeys as an MFA exemption.
5. Connect browser create/get, enrollment/list/removal and login with cancellation, unsupported-browser and retry states. Never persist raw assertions or grants in browser storage. Loss of all independently verified methods must fail closed, not become an email-based recovery shortcut.
6. Use real cryptographic assertions in API tests and Chromium's virtual authenticator for browser ceremonies. Cover purpose/family/version/origin/RP/UV/handle/ownership binding, bad signatures, expiry, replay, counter races, legacy refusal, session replacement and local MFA. A virtual authenticator is not physical-device or cross-browser evidence.

## Gates and remaining decisions

Each bounded slice needs root typecheck/lint/tests, E2E TypeScript, real-database tests, browser evidence, fresh migration replay/drift and four-layer review. This document does not mark task 3.3.4 or any later phase complete. Exact schema and handoff APIs will be finalized against the installed library before coding; a material deviation from the approved security policy requires an explicit decision, not a silent downgrade.

## Installed 5.1.0 findings

`lib/saml.js` verifies response and assertion signatures but does not enforce
response Destination or bearer Recipient, nor the configured IdP issuer on the
login path. Missing SubjectConfirmation can pass its request-correlation logic;
some timestamp checks are conditional on presence. The application wrapper must
require the exact protocol shape and mandatory fields. Use `xml-crypto` 6.3.3
verified-reference output for signed response-envelope checks and Node-SAML's
`profile.getAssertionXml()` for assertion/attribute checks, never its explicitly
unsigned `getSamlResponseXml()`. Keep cryptography in these maintained libraries,
allow only supported strong algorithms/transforms, and reject ambiguous XML.

The protocol layer receives a projection of a durable, already-consumed request,
not a process-local cache. Its cache adapter can resolve only that request ID and
creation time. Database one-use consumption remains the authentication boundary.
The cross-site POST handoff returns an opaque ticket in a URL fragment, stripped
before API completion, so it does not enter ordinary callback query/referrer logs.
