# SSO security confirmation: assurance decision

Status: user approved **Bound provider proof** on 2026-10-05 for the SSO-only
portion of task 3.3.3b. Password-authenticated linking is separate and unaffected.

## Verified provider contracts

Official documentation retrieved through Tavily on 2026-10-05:

- [Google security bundle](https://developers.google.com/identity/siwg/security-bundle):
  “Google does not support Google Account reauth requests.” Optional `auth_time`
  and `amr` claims require the relevant published-app configuration. Google also
  describes device-trust changes that can update `auth_time`; a recent value is
  not an unconditional guarantee of fresh password entry.
- [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect):
  documented `prompt` values are `none`, `consent` and `select_account`. Consent
  and account selection do not establish fresh credential entry.
- [GitHub OAuth authorization](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps):
  `prompt=select_account` forces account selection; existing authorization can
  complete automatically. This documentation does not establish a supported
  forced-fresh-authentication contract.

These are documentation findings, not live-provider verification. No unsupported
`prompt=login`, invented freshness claim or local production bypass is acceptable.

## Decision

Two different policies are possible and must not share a misleading assurance
label:

1. **Provider-session confirmation.** Require a new one-use OAuth/PKCE round trip
   proving the exact already-verified provider subject, bound to the original
   FlowMind session, account security version and intended operation. Require an
   unused local MFA factor when already enabled. This allows initial authenticator
   enrollment for provider-only accounts, but an existing provider session can
   satisfy the provider step without a new password or provider factor. Label the
   UI accordingly, never as forced fresh provider authentication.
2. **Independent fresh credential.** Require an independently enrolled local
   password/passkey/factor or an explicitly verified recovery procedure. A
   provider-only account without such a method remains blocked from these
   security changes until that prerequisite exists. An ordinary OAuth round trip
   cannot silently satisfy this policy.

The first policy is the approved choice for the planned provider-only
enrollment flow, with its lower assurance explicitly accepted. It does not
protect against an attacker controlling both the FlowMind session and the current
provider session when no independent local factor exists. The second policy is
appropriate if fresh independent proof is mandatory.

Under either policy: no matching-email merge, no transfer of account ownership,
no promotion of an unverified legacy mapping without independent ownership proof,
no generic reusable security grant, and no provider secrets in browser storage.
Credential changes must still invalidate prior sessions atomically. The choice
does not certify SAML, passkeys, live providers or the rest of the completion plan.

## Implementation sequence

- Forward migration: a `security` OAuth purpose, exact source account and a
  constrained action (`mfa_enroll`, `mfa_disable`, `link_google`, `link_github`).
  No general-purpose security grant. Login and password linking remain distinct.
- Initiation requires the original active family, a verified provider mapping and
  an unused local factor if enabled. Only passwordless accounts use this path.
  Callback proves that exact mapping and rechecks family/version after exchange.
- Disable applies atomically at callback. Enrollment returns an encrypted-at-rest,
  short-lived enrollment record with an opaque token, bound to the source account,
  family and version; final TOTP confirmation consumes it and replaces sessions.
  Its token/secret/recovery codes stay only in callback component memory.
- Linking starts a second one-use target-provider attempt only after the source
  proof. Preserve the source mapping binding through final linking. The browser
  stores only nonsecret purpose/return hints between provider navigations.
- Regression tests cover wrong subject, purpose/session/version/action, legacy
  mappings, factor reuse/failure counters, expiry/replay, concurrent completion,
  identity removal, password-account downgrade refusal and real browser flows.
