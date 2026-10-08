import { createHash, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import { prisma } from "@flowmind/db";
import { consumeMfaChallenge, createMfaChallenge, MfaError } from "./mfa";
import { AUTH_ISSUER, AUTH_AUDIENCE, JWT_SECRET, newRefreshCredential, signAccessToken, insertAuthSession, type AuthTokens } from "./session-credentials";
export { AUTH_ISSUER, AUTH_AUDIENCE, resolveAuthSecret, type AuthTokens } from "./session-credentials";

const REFRESH_PATTERN = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const principalFields = { id: true, email: true, name: true, role: true, tier: true, orgId: true, authVersion: true } as const;

export class InvalidAuthTokenError extends Error {
  constructor() { super("Invalid or expired authentication credential"); this.name = "InvalidAuthTokenError"; }
}

export interface AccessClaims {
  sub: string;
  sid: string;
  type: "access";
  iss: typeof AUTH_ISSUER;
  aud: typeof AUTH_AUDIENCE;
  iat: number;
  exp: number;
}

export function parseAccessClaims(value: unknown): AccessClaims {
  if (!value || typeof value !== "object") throw new InvalidAuthTokenError();
  const claims = value as Record<string, unknown>;
  if (typeof claims.sub !== "string" || !claims.sub || typeof claims.sid !== "string" || !claims.sid
    || claims.type !== "access" || claims.iss !== AUTH_ISSUER || claims.aud !== AUTH_AUDIENCE
    || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000
    || typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat > Date.now() / 1000 + 5
    || claims.exp <= claims.iat || claims.exp - claims.iat > 15 * 60) throw new InvalidAuthTokenError();
  return { sub: claims.sub, sid: claims.sid, type: claims.type, iss: claims.iss, aud: claims.aud, iat: claims.iat, exp: claims.exp };
}

function verifySignature(token: string): AccessClaims {
  if (!token || token.length > 4096) throw new InvalidAuthTokenError();
  try {
    return parseAccessClaims(jwt.verify(token, JWT_SECRET, {
      algorithms: ["HS256"], issuer: AUTH_ISSUER, audience: AUTH_AUDIENCE,
    }));
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof InvalidAuthTokenError) throw new InvalidAuthTokenError();
    throw error;
  }
}

export async function authenticateAccessClaims(value: unknown) {
  const claims = parseAccessClaims(value);
  const session = await prisma.authSession.findUnique({ where: { id: claims.sid }, include: { user: { select: principalFields } } });
  if (!session || session.userId !== claims.sub || session.revokedAt || session.expiresAt.getTime() <= Date.now()
    || session.authVersion !== session.user.authVersion) throw new InvalidAuthTokenError();
  return { user: session.user, sessionId: session.id, expiresAt: new Date(Math.min(claims.exp * 1000, session.expiresAt.getTime())) };
}

export async function verifyAccessToken(token: string) {
  return authenticateAccessClaims(verifySignature(token));
}

export async function createAuthSession(userId: string, authVersion: number): Promise<AuthTokens> {
  return prisma.$transaction(async (db) => {
    await db.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const user = await db.user.findUnique({ where: { id: userId }, select: { authVersion: true, mfaEnabled: true } });
    if (!user || user.authVersion !== authVersion) throw new InvalidAuthTokenError();
    if (user.mfaEnabled) throw new MfaError("REQUIRED", "An authenticator challenge must be completed before issuing a session");
    return insertAuthSession(db, userId, authVersion);
  });
}

export async function beginAuthSession(userId: string, authVersion: number) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { authVersion: true, mfaEnabled: true } });
  if (!user || user.authVersion !== authVersion) throw new InvalidAuthTokenError();
  return user.mfaEnabled ? createMfaChallenge(userId, authVersion) : createAuthSession(userId, authVersion);
}

export async function completeMfaSession(challengeToken: string, code: string) {
  const result = await prisma.$transaction(async (db) => {
    const user = await consumeMfaChallenge(db, challengeToken, code);
    if (!user) return null;
    const tokens = await insertAuthSession(db, user.id, user.authVersion);
    const principal = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: principalFields });
    return { user: principal, tokens };
  });
  if (!result) throw new MfaError("INVALID", "Invalid, expired or already used authenticator challenge or code");
  return result;
}

export async function rotateAuthSession(token: string) {
  const match = REFRESH_PATTERN.exec(token);
  if (!match) throw new InvalidAuthTokenError();
  const id = match[1]!;
  const tokenHash = createHash("sha256").update(token).digest();
  const result = await prisma.$transaction(async (db) => {
    const reference = await db.authRefreshToken.findUnique({ where: { id }, select: { sessionId: true } });
    if (!reference) return null;
    await db.$queryRaw`SELECT "id" FROM "auth_sessions" WHERE "id" = ${reference.sessionId} FOR UPDATE`;
    const credential = await db.authRefreshToken.findUnique({ where: { id }, include: { session: { include: { user: { select: principalFields } } } } });
    if (!credential) return null;
    const storedHash = Buffer.from(credential.tokenHash, "hex");
    if (storedHash.length !== tokenHash.length || !timingSafeEqual(storedHash, tokenHash)) return null;
    const session = credential.session;
    const now = new Date();
    if (session.revokedAt || session.expiresAt <= now || session.authVersion !== session.user.authVersion) return null;
    if (credential.usedAt) {
      await db.authSession.update({ where: { id: session.id }, data: { revokedAt: now } });
      // Return instead of throwing so replay revocation commits.
      return null;
    }
    await db.authRefreshToken.update({ where: { id }, data: { usedAt: now } });
    const next = newRefreshCredential();
    await db.authRefreshToken.create({ data: { id: next.id, tokenHash: next.tokenHash, sessionId: session.id } });
    return { user: session.user, tokens: { accessToken: signAccessToken(session.userId, session.id), refreshToken: next.token } };
  });
  if (!result) throw new InvalidAuthTokenError();
  return result;
}

export async function revokeAuthSession(sessionId: string, userId: string): Promise<void> {
  await prisma.authSession.updateMany({ where: { id: sessionId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function revokeAccessToken(token: string): Promise<void> {
  const claims = verifySignature(token);
  await revokeAuthSession(claims.sid, claims.sub);
}

export async function revokeRefreshToken(token: string): Promise<void> {
  const match = REFRESH_PATTERN.exec(token);
  if (!match) return;
  const credential = await prisma.authRefreshToken.findUnique({ where: { id: match[1]! } });
  if (!credential) return;
  const stored = Buffer.from(credential.tokenHash, "hex");
  const supplied = createHash("sha256").update(token).digest();
  if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) return;
  await prisma.authSession.updateMany({ where: { id: credential.sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}
