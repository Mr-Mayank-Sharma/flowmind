import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import * as OTPAuth from "otpauth";
import { prisma, type Prisma } from "@flowmind/db";
import { insertAuthSession } from "./session-credentials";
import { lockOAuthSession, providerConfirmationError, type OAuthSessionBinding } from "./oauth-session";

const SECRET_PREFIX = "mfa:v1:";
const CHALLENGE_PATTERN = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;

export class MfaError extends Error {
  constructor(public readonly reason: "REQUIRED" | "INVALID" | "CONFLICT" | "REAUTHENTICATION", message: string) {
    super(message);
    this.name = "MfaError";
  }
}

export interface MfaLoginChallenge {
  mfaRequired: true;
  challengeToken: string;
  expiresAt: string;
}

function encryptionKey(): Buffer {
  if (!process.env.ENCRYPTION_KEY && process.env.NODE_ENV === "production") throw new Error("ENCRYPTION_KEY must be set for MFA");
  return createHash("sha256").update(process.env.ENCRYPTION_KEY || "flowmind-dev-encryption-key").digest();
}

function encryptSecret(userId: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`flowmind:mfa:${userId}`));
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return SECRET_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function decryptSecret(userId: string, stored: string): string {
  if (!stored.startsWith(SECRET_PREFIX)) {
    if (/^[A-Z2-7]{16,128}$/.test(stored)) return stored;
    throw new Error("Invalid stored MFA secret");
  }
  const data = Buffer.from(stored.slice(SECRET_PREFIX.length), "base64");
  if (data.length < 29) throw new Error("Invalid encrypted MFA secret");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(`flowmind:mfa:${userId}`));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

function authenticator(secret: string, label = "FlowMind") {
  return new OTPAuth.TOTP({ issuer: "FlowMind", label, algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) });
}

function validStep(secret: string, code: string): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const timestamp = Date.now();
  const delta = authenticator(secret).validate({ token: code, window: 1, timestamp });
  return delta === null ? null : Math.floor(timestamp / 30_000) + delta;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const recoveryHash = (userId: string, code: string) => hash(`${userId}:${code.trim().toLowerCase()}`);

async function lockUser(db: Prisma.TransactionClient, userId: string) {
  await db.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw new MfaError("INVALID", "Account is unavailable");
  return user;
}

async function requirePassword(user: { passwordHash: string | null }, password: string) {
  if (!user.passwordHash || !password || Buffer.byteLength(password, "utf8") > 72 || !await bcrypt.compare(password, user.passwordHash)) {
    throw new MfaError("REAUTHENTICATION", "Confirm your current password before changing security settings");
  }
}

export async function consumeFactor(db: Prisma.TransactionClient, user: Awaited<ReturnType<typeof lockUser>>, code: string): Promise<boolean> {
  if (!user.mfaEnabled || !user.mfaSecret) return false;
  if (user.mfaLockedUntil && user.mfaLockedUntil > new Date()) return false;
  const step = validStep(decryptSecret(user.id, user.mfaSecret), code);
  if (step !== null && (user.mfaLastStep === null || step > user.mfaLastStep)) {
    await db.user.update({ where: { id: user.id }, data: { mfaLastStep: step, mfaFailedAttempts: 0, mfaLockedUntil: null, mfaSecret: encryptSecret(user.id, decryptSecret(user.id, user.mfaSecret)) } });
    return true;
  }
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{8}){3}$/.test(code.trim().toLowerCase())) {
    const consumed = await db.mfaRecoveryCode.updateMany({ where: { userId: user.id, codeHash: recoveryHash(user.id, code), usedAt: null }, data: { usedAt: new Date() } });
    if (consumed.count === 1) {
      await db.user.update({ where: { id: user.id }, data: { mfaFailedAttempts: 0, mfaLockedUntil: null } });
      return true;
    }
  }
  await recordFactorFailure(db, user);
  return false;
}

async function recordFactorFailure(db: Prisma.TransactionClient, user: Awaited<ReturnType<typeof lockUser>>) {
  if (user.mfaLockedUntil && user.mfaLockedUntil > new Date()) return;
  const attempts = (user.mfaLockedUntil ? 0 : user.mfaFailedAttempts) + 1;
  await db.user.update({ where: { id: user.id }, data: { mfaFailedAttempts: attempts, mfaLockedUntil: attempts >= 5 ? new Date(Date.now() + 15 * 60_000) : null } });
}

export async function createMfaChallenge(userId: string, authVersion: number): Promise<MfaLoginChallenge> {
  const id = randomUUID();
  const challengeToken = `${id}.${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  await prisma.mfaChallenge.create({ data: { id, userId, authVersion, tokenHash: hash(challengeToken), expiresAt } });
  return { mfaRequired: true, challengeToken, expiresAt: expiresAt.toISOString() };
}

export async function consumeMfaChallenge(db: Prisma.TransactionClient, token: string, code: string) {
  const match = CHALLENGE_PATTERN.exec(token);
  if (!match) return null;
  await db.$queryRaw`SELECT "id" FROM "mfa_challenges" WHERE "id" = ${match[1]!} FOR UPDATE`;
  const challenge = await db.mfaChallenge.findUnique({ where: { id: match[1]! } });
  if (!challenge || challenge.usedAt || challenge.expiresAt <= new Date() || challenge.attempts >= 5) return null;
  const stored = Buffer.from(challenge.tokenHash, "hex");
  const supplied = Buffer.from(hash(token), "hex");
  if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) return null;
  const user = await lockUser(db, challenge.userId);
  if (user.authVersion !== challenge.authVersion || !await consumeFactor(db, user, code)) {
    await db.mfaChallenge.update({ where: { id: challenge.id }, data: { attempts: { increment: 1 } } });
    return null;
  }
  await db.mfaChallenge.update({ where: { id: challenge.id }, data: { usedAt: new Date() } });
  return user;
}

export async function setupMfaTOTP(userId: string, password: string) {
  return prisma.$transaction(async (db) => {
    const user = await lockUser(db, userId);
    await requirePassword(user, password);
    if (user.mfaEnabled) throw new MfaError("CONFLICT", "Disable the existing authenticator before replacing it");
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    await db.user.update({ where: { id: userId }, data: { mfaPendingSecret: encryptSecret(userId, secret), mfaPendingExpiresAt: expiresAt } });
    return { secret, otpauthUrl: authenticator(secret, user.email).toString(), expiresAt: expiresAt.toISOString() };
  });
}

export async function confirmMfaTOTP(userId: string, password: string, code: string) {
  const result = await prisma.$transaction(async (db) => {
    const user = await lockUser(db, userId);
    await requirePassword(user, password);
    if (user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is already enabled");
    if (!user.mfaPendingSecret || !user.mfaPendingExpiresAt || user.mfaPendingExpiresAt <= new Date()) throw new MfaError("INVALID", "Authenticator setup expired; start again");
    if (user.mfaLockedUntil && user.mfaLockedUntil > new Date()) return null;
    const step = validStep(decryptSecret(userId, user.mfaPendingSecret), code);
    if (step === null) { await recordFactorFailure(db, user); return null; }
    return enableVerifiedMfa(db, user, user.mfaPendingSecret, step);
  });
  if (!result) throw new MfaError("INVALID", "Invalid authenticator code or too many attempts; wait before trying again");
  return result;
}

export async function disableMfaTOTP(userId: string, password: string, code: string) {
  const disabled = await prisma.$transaction(async (db) => {
    const user = await lockUser(db, userId);
    await requirePassword(user, password);
    if (!await consumeFactor(db, user, code)) return false;
    return disableVerifiedMfa(db, user);
  });
  if (!disabled) throw new MfaError("INVALID", "Invalid or already used authenticator or recovery code, or too many attempts");
  return disabled;
}

export async function verifyMfaTOTP(userId: string, password: string, code: string): Promise<boolean> {
  return prisma.$transaction(async (db) => {
    const user = await lockUser(db, userId);
    await requirePassword(user, password);
    return consumeFactor(db, user, code);
  });
}

async function enableVerifiedMfa(db: Prisma.TransactionClient, user: Awaited<ReturnType<typeof lockUser>>, secret: string, step: number) {
  const userId = user.id;
  const recoveryCodes = Array.from({ length: 10 }, () => Array.from({ length: 4 }, () => randomBytes(4).toString("hex")).join("-"));
  await db.user.update({ where: { id: userId }, data: { mfaEnabled: true, mfaSecret: secret, mfaPendingSecret: null, mfaPendingExpiresAt: null, mfaLastStep: step, mfaFailedAttempts: 0, mfaLockedUntil: null, authVersion: { increment: 1 } } });
  await db.mfaRecoveryCode.deleteMany({ where: { userId } });
  await db.mfaRecoveryCode.createMany({ data: recoveryCodes.map((value) => ({ userId, codeHash: recoveryHash(userId, value) })) });
  await db.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  return { recoveryCodes, tokens: await insertAuthSession(db, userId, user.authVersion + 1) };
}

export async function disableVerifiedMfa(db: Prisma.TransactionClient, user: Awaited<ReturnType<typeof lockUser>>) {
  if (!user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is not enabled");
  await db.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecret: null, mfaPendingSecret: null, mfaPendingExpiresAt: null, mfaLastStep: null, mfaFailedAttempts: 0, mfaLockedUntil: null, authVersion: { increment: 1 } } });
  await db.mfaRecoveryCode.deleteMany({ where: { userId: user.id } });
  await db.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
  return { tokens: await insertAuthSession(db, user.id, user.authVersion + 1) };
}

export async function beginProviderMfaEnrollment(db: Prisma.TransactionClient, user: Awaited<ReturnType<typeof lockUser>>, binding: OAuthSessionBinding & { accountId: string }) {
  if (user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is already enabled");
  const id = randomUUID();
  const enrollmentToken = `${id}.${randomBytes(32).toString("base64url")}`;
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  await db.providerMfaEnrollment.create({ data: { id, sessionId: binding.sessionId, accountId: binding.accountId, authVersion: binding.authVersion, tokenHash: hash(enrollmentToken), secret: encryptSecret(user.id, secret), expiresAt } });
  return { kind: "mfa_enrollment" as const, enrollmentToken, secret, otpauthUrl: authenticator(secret, user.email).toString(), expiresAt: expiresAt.toISOString() };
}

export async function confirmProviderMfaEnrollment(userId: string, sessionId: string, enrollmentToken: string, code: string) {
  const match = CHALLENGE_PATTERN.exec(enrollmentToken);
  if (!match) throw providerConfirmationError();
  const result = await prisma.$transaction(async (db) => {
    const enrollment = await db.providerMfaEnrollment.findUnique({ where: { id: match[1]! } });
    if (!enrollment || enrollment.sessionId !== sessionId || enrollment.usedAt || enrollment.expiresAt <= new Date()) throw providerConfirmationError();
    const stored = Buffer.from(enrollment.tokenHash, "hex");
    const supplied = Buffer.from(hash(enrollmentToken), "hex");
    if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) throw providerConfirmationError();
    const user = await lockOAuthSession(db, { userId, sessionId, accountId: enrollment.accountId, authVersion: enrollment.authVersion });
    if (user.mfaEnabled) throw new MfaError("CONFLICT", "Authenticator is already enabled");
    if (user.mfaLockedUntil && user.mfaLockedUntil > new Date()) return null;
    const step = validStep(decryptSecret(userId, enrollment.secret), code);
    if (step === null) { await recordFactorFailure(db, user); return null; }
    const consumed = await db.providerMfaEnrollment.updateMany({ where: { id: enrollment.id, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
    if (consumed.count !== 1) throw providerConfirmationError();
    return { user, ...await enableVerifiedMfa(db, user, enrollment.secret, step) };
  });
  if (!result) throw new MfaError("INVALID", "Invalid authenticator code or too many attempts; wait before trying again");
  return result;
}
