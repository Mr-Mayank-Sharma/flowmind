import type { Prisma } from "@flowmind/db";
import { OAuthError } from "./oauth";

export interface OAuthSessionBinding {
  userId: string;
  sessionId: string;
  authVersion: number;
  accountId?: string;
}

export function providerConfirmationError(): OAuthError {
  return new OAuthError("IDENTITY", "Provider confirmation is invalid or expired. Restart from security settings using the original verified identity.");
}

export async function lockOAuthSession(db: Prisma.TransactionClient, binding: OAuthSessionBinding) {
  await db.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${binding.userId} FOR UPDATE`;
  await db.$queryRaw`SELECT "id" FROM "auth_sessions" WHERE "id" = ${binding.sessionId} FOR UPDATE`;
  const session = await db.authSession.findUnique({ where: { id: binding.sessionId }, include: { user: true } });
  if (!session || session.userId !== binding.userId || session.revokedAt || session.expiresAt <= new Date()
    || session.authVersion !== binding.authVersion || session.user.authVersion !== binding.authVersion) throw providerConfirmationError();
  if (binding.accountId) {
    const account = await db.account.findUnique({ where: { id: binding.accountId } });
    if (!account?.verifiedAt || account.userId !== binding.userId || session.user.passwordHash) throw providerConfirmationError();
  }
  return session.user;
}
