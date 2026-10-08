import { prisma, type OAuthSecurityAction } from "@flowmind/db";
import { exchangeOAuthIdentity, type OAuthCodeInput, type OAuthProvider } from "./oauth";
import { lockOAuthSession, providerConfirmationError, type OAuthSessionBinding } from "./oauth-session";
import { beginProviderMfaEnrollment, consumeFactor, disableVerifiedMfa, MfaError } from "./mfa";
import { createWebAuthnRegistration, removeBoundWebAuthnCredential } from "./webauthn";

export interface OAuthSecurityBinding extends OAuthSessionBinding {
  accountId: string;
  action: OAuthSecurityAction;
  targetCredentialId?: string;
}

export async function authorizeProviderConfirmation(userId: string, sessionId: string, provider: OAuthProvider, action: OAuthSecurityAction, factor?: string, targetCredentialId?: string): Promise<OAuthSecurityBinding> {
  const result = await prisma.$transaction(async (db) => {
    const session = await db.authSession.findUnique({ where: { id: sessionId } });
    if (!session) throw providerConfirmationError();
    const user = await lockOAuthSession(db, { userId, sessionId, authVersion: session.authVersion });
    if (user.passwordHash) throw new MfaError("REAUTHENTICATION", "Use your current password for security changes");
    const account = await db.account.findFirst({ where: { userId, provider, verifiedAt: { not: null } }, orderBy: [{ verifiedAt: "asc" }, { id: "asc" }] });
    if (!account) throw providerConfirmationError();
    if (action === "mfa_enroll" && user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is already enabled");
    if (action === "mfa_disable" && !user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is not enabled");
    if (action === "passkey_remove") {
      if (!targetCredentialId || !await db.webAuthnCredential.findFirst({ where: { id: targetCredentialId, userId } })) throw providerConfirmationError();
    } else if (targetCredentialId !== undefined) throw providerConfirmationError();
    if (user.mfaEnabled && !await consumeFactor(db, user, factor ?? "")) return null;
    return { userId, sessionId, authVersion: user.authVersion, accountId: account.id, action, targetCredentialId };
  });
  if (!result) throw new MfaError("REAUTHENTICATION", "Confirm an unused authenticator or recovery code before continuing");
  return result;
}

export async function completeProviderConfirmation(input: OAuthCodeInput, binding: OAuthSecurityBinding, passkeyBindingHash?: string) {
  const identity = await exchangeOAuthIdentity(input);
  return prisma.$transaction(async (db) => {
    const user = await lockOAuthSession(db, binding);
    const account = await db.account.findUnique({ where: { id: binding.accountId } });
    if (!account || account.provider !== identity.provider || account.providerAccountId !== identity.subject) throw providerConfirmationError();
    if (binding.action === "mfa_enroll") return beginProviderMfaEnrollment(db, user, binding);
    if (binding.action === "mfa_disable") return { kind: "complete" as const, user, ...await disableVerifiedMfa(db, user) };
    if (binding.action === "passkey_enroll") {
      if (!passkeyBindingHash) throw providerConfirmationError();
      const options = await createWebAuthnRegistration(db, binding, passkeyBindingHash);
      const challenge = await db.webAuthnChallenge.findUniqueOrThrow({ where: { challenge: options.challenge } });
      return { kind: "passkey_enrollment" as const, options, expiresAt: challenge.expiresAt.toISOString() };
    }
    if (binding.action === "passkey_remove") {
      if (!binding.targetCredentialId) throw providerConfirmationError();
      return { kind: "complete" as const, ...await removeBoundWebAuthnCredential(db, binding, binding.targetCredentialId) };
    }
    return { kind: "provider_link" as const, provider: binding.action === "link_google" ? "google" as const : "github" as const, binding };
  });
}
