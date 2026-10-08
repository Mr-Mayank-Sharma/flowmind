import { createHash, randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Prisma } from "@flowmind/db";

export const AUTH_ISSUER = "flowmind";
export const AUTH_AUDIENCE = "flowmind-api";

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export function resolveAuthSecret(): string {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === "production") throw new Error("JWT_SECRET must be set in production");
  console.warn("WARNING: JWT_SECRET not set, using insecure fallback for development only");
  return "dev-secret-change-in-production-32chars!";
}

export const JWT_SECRET = resolveAuthSecret();

export function newRefreshCredential() {
  const id = randomUUID();
  const token = `${id}.${randomBytes(32).toString("base64url")}`;
  return { id, token, tokenHash: createHash("sha256").update(token).digest("hex") };
}

export function signAccessToken(userId: string, sessionId: string): string {
  return jwt.sign({ sub: userId, sid: sessionId, type: "access" }, JWT_SECRET, {
    algorithm: "HS256", issuer: AUTH_ISSUER, audience: AUTH_AUDIENCE, expiresIn: "15m", jwtid: randomUUID(),
  });
}

export async function insertAuthSession(db: Prisma.TransactionClient, userId: string, authVersion: number): Promise<AuthTokens> {
  const credential = newRefreshCredential();
  const session = await db.authSession.create({ data: {
    userId, authVersion, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    refreshTokens: { create: { id: credential.id, tokenHash: credential.tokenHash } },
  } });
  return { accessToken: signAccessToken(userId, session.id), refreshToken: credential.token };
}
