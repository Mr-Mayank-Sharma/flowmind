# SAML and passkey security review

## Files reviewed

- `packages/auth/src/{saml-protocol,saml-identity,webauthn,oauth,oauth-security,oauth-session,oauth-link,mfa,sessions,index}.ts`
- `packages/db/prisma/schema.prisma`, migrations
  `20261005030000_durable_saml_proof`, `20261005040000_webauthn_contracts` and
  `20261006000000_provider_passkey_confirmation`, and `packages/db/src/verify-migrations.ts`
- `apps/api/src/lib/{saml-attempt,webauthn-attempt,oauth-attempt,browser-auth,log-redaction}.ts`,
  `plugins/{saml,browser-security}.ts`, `routers/auth.ts` and authentication middleware
- Web auth transport/types, auth hook, SAML/provider navigation, both callback
  pages, login, MFA/passkey/provider/SAML settings and provider confirmation forms
- Auth/SAML/WebAuthn unit and real-database tests, browser journeys and test-only
  cryptographic/provider fixtures, operator docs and the product evidence matrix

## Overall assessment

APPROVE for the bounded local 3.3.4 contracts. Direct source review is complete
under the approved Task-unavailable exception; all root, integration, migration
and full browser gates pass, with no outstanding critical or major finding in
this slice. This does not certify live IdP/device interoperability, fresh provider
credentials or the rest of FlowMind.

## Four-layer findings

- Correctness: durable one-use attempts bind browser, purpose, request/configuration
  and original session/version. Registration/removal and identity linking recheck
  ownership under locks and replace sessions atomically. Authentication verifies
  stored keys, user handles and counters with a compare-and-swap. Exact verified
  OAuth subjects arbitrate provisioning races; email conflicts never link users.
- Security: both SAML envelopes require fixed-certificate signatures, strict XML
  shape/algorithms and request/audience/recipient/time checks. ACS staging cannot
  authenticate and uses attempt-bound encrypted assertions plus a fragment-only
  handoff. Passkeys require exact origin/RP, resident keys and user verification;
  legacy user JSON is not trusted. Local MFA remains mandatory with no ordinary
  session before factor completion. Passwordless operations retain the accepted
  exact-source provider-session policy, not a freshness guarantee.
- Performance: provider exchange and cryptographic verification stay outside
  identity/session transactions. Indexed attempts and user-then-session locks
  bound critical sections. Five private read methods share only a pending
  account/token/epoch-bound promise, never settled results or mutations. Logout
  no longer causes duplicate navigation or signed-out private-query loops.
- Style/maintainability: parsed strict boundaries, discriminated operation/result
  types and shared locked session helpers replace caller-controlled credential
  state. Forms expose explicit device gestures, unavailable/error/restart states,
  accessible labels and reduced-motion Lucide feedback. Operator documentation
  describes unsupported profiles, legacy reenrollment and exact evidence limits.

## Critical / major issues

None outstanding in the reviewed source. Browser investigation found and repaired
stale-session clearing, logout-triggered private-query loops, redundant concurrent
private reads and malformed SAML callback URL retention. The last repair strips
both initial malformed URLs and subsequent same-document fragment changes, clears
the visible challenge and requires restarting without exchanging a second proof.
The focused browser regression passes with zero completion requests or credentials.
No rate limit, retry setting, journey timeout, assertion or legacy-verification
guard was weakened to obtain a passing result.

## Minor issues and limitations

- `apps/api/src/lib/oauth-attempt.ts:29`,
  `apps/api/src/lib/saml-attempt.ts:78` and
  `packages/auth/src/webauthn.ts:240`: expiry/one-use are enforced, but expired
  attempt retention and per-browser cookie-pressure controls remain lifecycle/
  operation-budget work in 3.7/6.2. Expired staged assertions remain encrypted
  until cleanup; successfully consumed staging clears its ciphertext.
- `apps/web/src/components/layout-with-sidebar.tsx:51`: the SAML callback still
  uses the shared sidebar layout. Broader public/auth layout, keyboard, responsive
  and visual acceptance remains phase 7, not inferred from these desktop journeys.
- `e2e/fixtures.ts:15`: unchanged global/FREE-user budgets and shared-loopback
  pacing are not proof of correct production rate-limit identity or quota policy.
- `e2e/oauth.spec.ts:60`, `e2e/saml.spec.ts:6` and `e2e/passkey.spec.ts:53`:
  HTTP/signed-assertion/virtual-authenticator fixtures are not live consent,
  provider PKCE/redirect/freshness, IdP interoperability, physical-device or
  cross-browser evidence. Full product isolation, SSE and deployment remain later
  acceptance tasks.

## Positive observations

Browser binding and server-owned identity/key records make stolen callback values
insufficient on their own. Cryptographic fixtures exercise the installed verifier
and actual ACS/tRPC/browser paths instead of bypassing signatures. Proofs, options,
assertions, factors and recovery material never enter persistent browser storage;
logs redact sensitive fields. Fresh migration replay is independently reproducible
and deletes only the tool-owned schema, not existing data.

## Verification

- Root `pnpm typecheck`, `pnpm lint`, `pnpm test` pass sequentially after the final
  callback repair: 26 typecheck, three lint and 15 test tasks. Web: 85; API: 101;
  auth: 67. Pipeline: 97 passes and one pre-existing public-network skip. Some
  unchanged tasks use Turbo cache; there are no TypeScript or ESLint failures.
- `pnpm exec tsc --noEmit --project e2e/tsconfig.json` and `git diff --check` pass.
- Latest real-database integration gate: nine files, 210 tests pass, including
  76 OAuth, 50 SAML and 29 passkey cases. Backend code is unchanged since that gate.
- All 22 migrations replay from empty using root `pnpm test:migrations`; Prisma
  reports no difference and the UUID schema is cleaned up. Existing databases
  and unrelated services are untouched.
- Four focused password/provider passkey journeys pass with real rate limits.
  The final malformed-query/repeated-fragment SAML regression passes in isolation.
- Full post-repair `pnpm test:e2e`: all 32 tests pass in 17.7 minutes, with one
  worker and zero retries: three password/MFA auth, three health/login/metrics,
  15 OAuth, nine SAML and two password-passkey journeys. This supersedes the
  previous 31-pass/one-malformed-fragment failure for this repaired contract.
- No live provider, full production build, container/restart or deployment success
  is claimed. The optional Qdrant compatibility warning remains nonfatal.

## Philosophy checklist

- Guard clauses and strict trusted boundary parsing: pass.
- Predictable helpers and atomic state/session transitions: pass.
- Explicit failure/restart contracts and intentional naming: pass.
- Existing project typography, palette, spacing and depth: preserved.
- Purposeful loading, accessible labels and reduced-motion Lucide feedback: pass
  within this slice; comprehensive visual/keyboard/device verification remains
  phase 7 and external acceptance work.
