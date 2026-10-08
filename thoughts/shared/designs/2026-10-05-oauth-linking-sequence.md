# OAuth security implementation sequence

This refines approved task 3.3.3b without marking it complete.

1. Implement explicit linking for independently authenticated password accounts,
   requiring current password and an unused factor when MFA is enabled. Bind the
   one-use attempt to its purpose, durable session and account security version.
2. Verify the provider identity again at callback, then recheck the original
   session/version under database locks. Never move an identity between users or
   merge accounts by email. A same-owner legacy identity may be verified only
   through this explicit independent-credential flow. Replace all sessions after
   adding/verifying an authentication method, atomically with the identity change.
3. Add API concurrency/revocation/purpose tests and settings/browser journeys.
4. Continue provider-bound SSO reauthentication and SSO-only security settings as
   a separate step, without substituting an ordinary session for reauthentication.
   Provider round-trip identity verification must not be described as proof that
   the provider forced fresh password/factor entry. Determine that contract before
   implementing its assurance claims; live provider evidence is still unavailable.

An SSO-only legacy account with no independently verified sign-in method must
remain refused pending an operator recovery procedure with independent ownership
proof. Matching email, possession of an old unverified mapping or manually setting
`verifiedAt` is not recovery. No ownership transfer or data deletion is authorized.

Use a new forward migration; the applied OAuth-attempt migration is immutable.
Persist only attempt purpose/session/version in addition to existing hashes. No
password, factor, provider token or callback code belongs in browser storage.
