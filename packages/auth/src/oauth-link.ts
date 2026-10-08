import bcrypt from "bcryptjs";
import { prisma, Prisma } from "@flowmind/db";
import { MfaError, verifyMfaTOTP } from "./mfa";
import { OAuthError, exchangeOAuthIdentity, type OAuthCodeInput } from "./oauth";
import { insertAuthSession } from "./session-credentials";
import { lockOAuthSession, type OAuthSessionBinding } from "./oauth-session";

export type OAuthLinkBinding = OAuthSessionBinding;

function reauthenticationError(): MfaError {
  return new MfaError("REAUTHENTICATION", "Confirm your current password and authenticator, if enabled, before linking a provider");
}

export async function authorizeOAuthLink(userId: string, sessionId: string, password: string, factor?: string): Promise<OAuthLinkBinding> {
  const session = await prisma.authSession.findUnique({ where: { id: sessionId }, include: { user: true } });
  if (!session || session.userId !== userId || session.revokedAt || session.expiresAt <= new Date()
    || session.authVersion !== session.user.authVersion) throw reauthenticationError();
  const user = session.user;
  if (!user.passwordHash || !password || Buffer.byteLength(password, "utf8") > 72) throw reauthenticationError();
  const verified = user.mfaEnabled
    ? await verifyMfaTOTP(userId, password, factor ?? "")
    : await bcrypt.compare(password, user.passwordHash);
  if (!verified) throw reauthenticationError();
  return { userId, sessionId, authVersion: user.authVersion };
}

export async function completeOAuthLink(input: OAuthCodeInput, binding: OAuthLinkBinding) {
  const identity = await exchangeOAuthIdentity(input);
  try {
    return await prisma.$transaction(async (db) => {
      await lockOAuthSession(db, binding);
      const where = { provider_providerAccountId: { provider: identity.provider, providerAccountId: identity.subject } };
      const existing = await db.account.findUnique({ where });
      if (existing && (existing.userId !== binding.userId || existing.verifiedAt)) {
        throw new OAuthError("LINK_REQUIRED", "This provider identity is already linked. Accounts cannot be transferred or merged.");
      }
      if (existing) await db.account.update({ where: { id: existing.id }, data: { verifiedAt: new Date(), accessToken: null, refreshToken: null, idToken: null, expiresAt: null, tokenType: null, scope: null, sessionState: null } });
      else await db.account.create({ data: { userId: binding.userId, provider: identity.provider, providerAccountId: identity.subject, verifiedAt: new Date() } });
      const user = await db.user.update({ where: { id: binding.userId }, data: { authVersion: { increment: 1 } } });
      await db.authSession.updateMany({ where: { userId: binding.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      return { user, tokens: await insertAuthSession(db, user.id, user.authVersion) };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new OAuthError("LINK_REQUIRED", "This provider identity was linked by another request. Restart from security settings.");
    }
    throw error;
  }
}
