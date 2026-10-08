import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationExtensionsClientOutputs,
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/types";
import { Prisma, prisma } from "@flowmind/db";
import { z } from "zod";
import { authorizeOAuthLink } from "./oauth-link";
import { lockOAuthSession, type OAuthSessionBinding } from "./oauth-session";
import { insertAuthSession } from "./session-credentials";
import { isIP } from "node:net";

const RP_NAME = process.env.RP_NAME ?? "FlowMind";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const transportValues = ["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"] as const;
const transportSet = new Set<string>(transportValues);
const base64Url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/, "Invalid base64url value")
  .refine((value) => Buffer.from(value, "base64url").toString("base64url") === value, "Noncanonical base64url value");
const credentialId = base64Url(1366);
const clientData = base64Url(8192);

const extensionOutputs: z.ZodType<AuthenticationExtensionsClientOutputs> = z.object({
  appid: z.boolean().optional(),
  credProps: z.object({ rk: z.boolean().optional() }).strict().optional(),
  hmacCreateSecret: z.boolean().optional(),
}).strict();

const authenticatorAttachment = z.enum(["cross-platform", "platform"]);
const transports = z.array(z.enum(transportValues)).max(7);

export const webauthnRegistrationResponseSchema: z.ZodType<RegistrationResponseJSON> = z.object({
  id: credentialId,
  rawId: credentialId,
  response: z.object({
    clientDataJSON: clientData,
    attestationObject: base64Url(65536),
    authenticatorData: base64Url(16384).optional(),
    transports: transports.optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: base64Url(4096).optional(),
  }).strict(),
  authenticatorAttachment: authenticatorAttachment.optional(),
  clientExtensionResults: extensionOutputs,
  type: z.literal("public-key"),
}).strict();

export const webauthnAuthenticationResponseSchema: z.ZodType<AuthenticationResponseJSON> = z.object({
  id: credentialId,
  rawId: credentialId,
  response: z.object({
    clientDataJSON: clientData,
    authenticatorData: base64Url(16384),
    signature: base64Url(4096),
    userHandle: base64Url(86).optional(),
  }).strict(),
  authenticatorAttachment: authenticatorAttachment.optional(),
  clientExtensionResults: extensionOutputs,
  type: z.literal("public-key"),
}).strict();

export type WebAuthnRegistrationResponse = z.infer<typeof webauthnRegistrationResponseSchema>;
export type WebAuthnAuthenticationResponse = z.infer<typeof webauthnAuthenticationResponseSchema>;

export class WebAuthnError extends Error {
  constructor(
    readonly reason: "INVALID" | "EXPIRED" | "CONFLICT" | "UNAUTHORIZED",
    message = "Invalid or expired passkey operation",
  ) {
    super(message);
    this.name = "WebAuthnError";
  }
}

export function webauthnConfiguration() {
  const configured = process.env.APP_URL ?? "http://localhost:3000";
  const url = new URL(configured);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Passkeys require APP_URL to be an exact HTTP(S) origin");
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw new Error("Passkeys require a domain hostname, not an IP address");
  if (url.protocol !== "https:" && (process.env.NODE_ENV === "production" || url.hostname !== "localhost")) {
    throw new Error("Passkeys require HTTPS except on a development loopback origin");
  }
  const rpId = process.env.RP_ID ?? url.hostname;
  if (rpId !== url.hostname) throw new Error("RP_ID must exactly match the configured APP_URL hostname");
  return { origin: url.origin, rpId };
}

export function webauthnResponseChallenge(clientDataJSON: string, expectedType: "webauthn.create" | "webauthn.get"): string {
  try {
    const decoded = Buffer.from(clientDataJSON, "base64url").toString("utf8");
    const clientData: unknown = JSON.parse(decoded);
    if (!clientData || typeof clientData !== "object") throw new Error("Invalid client data");
    const values = clientData as Record<string, unknown>;
    if (values.type !== expectedType || typeof values.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(values.challenge)
      || values.crossOrigin !== undefined && values.crossOrigin !== false || values.topOrigin !== undefined) {
      throw new Error("Invalid client data");
    }
    return values.challenge;
  } catch {
    throw new WebAuthnError("INVALID");
  }
}

async function consumeChallenge(
  challenge: string,
  purpose: "registration" | "authentication",
  bindingHash: string,
  session?: { userId: string; sessionId: string },
) {
  const now = new Date();
  const config = webauthnConfiguration();
  const record = await prisma.webAuthnChallenge.findFirst({
    where: {
      challenge,
      purpose,
      usedAt: null,
      expiresAt: { gt: now },
      bindingHash,
      ...config,
      ...(session ? { userId: session.userId, sessionId: session.sessionId } : {}),
    },
  });
  if (!record) throw new WebAuthnError("EXPIRED");

  const consumed = await prisma.webAuthnChallenge.updateMany({
    where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (consumed.count !== 1) throw new WebAuthnError("EXPIRED");
  return record;
}

function storedTransports(values: string[]): AuthenticatorTransportFuture[] {
  return values.filter((value): value is AuthenticatorTransportFuture => transportSet.has(value));
}

function storedCounter(value: bigint): number {
  const counter = Number(value);
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffffffff) throw new WebAuthnError("INVALID");
  return counter;
}

export async function registerWebAuthn(userId: string, sessionId: string, password: string, bindingHash: string, factor?: string) {
  const binding = await authorizeOAuthLink(userId, sessionId, password, factor);
  return prisma.$transaction((db) => createWebAuthnRegistration(db, binding, bindingHash));
}

export async function createWebAuthnRegistration(db: Prisma.TransactionClient, binding: OAuthSessionBinding, bindingHash: string) {
  const config = webauthnConfiguration();
  const user = await lockOAuthSession(db, binding);
  const credentials = await db.webAuthnCredential.findMany({
    where: { userId: user.id },
    select: { credentialId: true, transports: true },
  });
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: config.rpId,
    userName: user.email,
    userDisplayName: user.name ?? user.email,
    userID: Buffer.from(user.id, "utf8"),
    attestationType: "none",
    excludeCredentials: credentials.map((credential) => ({
      id: credential.credentialId,
      transports: storedTransports(credential.transports),
    })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
  });
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await db.webAuthnChallenge.create({ data: {
    userId: user.id, sessionId: binding.sessionId, authVersion: binding.authVersion,
    accountId: binding.accountId,
    ...config, bindingHash, purpose: "registration", challenge: options.challenge, expiresAt,
  } });
  return options;
}

export async function verifyWebAuthnRegistration(userId: string, sessionId: string, credential: RegistrationResponseJSON, bindingHash: string) {
  const parsed = webauthnRegistrationResponseSchema.safeParse(credential);
  if (!parsed.success) throw new WebAuthnError("INVALID");
  const response = parsed.data;
  if (response.id !== response.rawId) throw new WebAuthnError("INVALID");
  const challenge = webauthnResponseChallenge(response.response.clientDataJSON, "webauthn.create");
  const stored = await consumeChallenge(challenge, "registration", bindingHash, { userId, sessionId });

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: stored.challenge,
      expectedOrigin: stored.origin,
      expectedRPID: stored.rpId,
      requireUserVerification: true,
    });
  } catch {
    throw new WebAuthnError("INVALID");
  }
  if (!verification.verified || !verification.registrationInfo) throw new WebAuthnError("INVALID");

  const info = verification.registrationInfo;
  if (info.credentialID !== response.id) throw new WebAuthnError("INVALID");
  try {
    return await prisma.$transaction(async (db) => {
      if (stored.authVersion === null) throw new WebAuthnError("INVALID");
      await lockOAuthSession(db, { userId, sessionId, authVersion: stored.authVersion, accountId: stored.accountId ?? undefined });
      await db.webAuthnCredential.create({
        data: {
          userId,
          credentialId: info.credentialID,
          userHandle: Buffer.from(userId).toString("base64url"),
          rpId: stored.rpId,
          publicKey: Buffer.from(info.credentialPublicKey),
          counter: BigInt(info.counter),
          transports: response.response.transports ?? [],
          credentialDeviceType: info.credentialDeviceType,
          credentialBackedUp: info.credentialBackedUp,
        },
      });
      return replaceSecuritySession(db, userId);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new WebAuthnError("CONFLICT", "This passkey is already registered");
    }
    throw error;
  }
}

export async function getWebAuthnAuthOptions(bindingHash: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const config = webauthnConfiguration();
  const options = await generateAuthenticationOptions({
    rpID: config.rpId,
    userVerification: "required",
  });

  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await prisma.webAuthnChallenge.create({ data: { ...config, bindingHash, purpose: "authentication", challenge: options.challenge, expiresAt } });
  return options;
}

export async function verifyWebAuthnAuthentication(credentialResponse: AuthenticationResponseJSON, bindingHash: string) {
  const parsed = webauthnAuthenticationResponseSchema.safeParse(credentialResponse);
  if (!parsed.success) throw new WebAuthnError("INVALID");
  const response = parsed.data;
  if (response.id !== response.rawId) throw new WebAuthnError("INVALID");
  const challenge = webauthnResponseChallenge(response.response.clientDataJSON, "webauthn.get");
  const storedChallenge = await consumeChallenge(challenge, "authentication", bindingHash);
  const credential = await prisma.webAuthnCredential.findUnique({ where: { credentialId: response.id }, include: { user: true } });
  if (!credential) throw new WebAuthnError("UNAUTHORIZED");

  if (credential.rpId !== storedChallenge.rpId || response.response.userHandle !== credential.userHandle) throw new WebAuthnError("INVALID");

  const currentCounter = storedCounter(credential.counter);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: storedChallenge.challenge,
      expectedOrigin: storedChallenge.origin,
      expectedRPID: storedChallenge.rpId,
      requireUserVerification: true,
      authenticator: {
        credentialID: credential.credentialId,
        credentialPublicKey: Uint8Array.from(credential.publicKey),
        counter: currentCounter,
        transports: storedTransports(credential.transports),
      },
    });
  } catch {
    throw new WebAuthnError("INVALID");
  }
  if (!verification.verified || verification.authenticationInfo.credentialID !== credential.credentialId
    || verification.authenticationInfo.credentialDeviceType !== credential.credentialDeviceType) throw new WebAuthnError("INVALID");

  const nextCounter = verification.authenticationInfo.newCounter;
  if (!Number.isSafeInteger(nextCounter) || nextCounter < currentCounter || nextCounter > 0xffffffff) throw new WebAuthnError("INVALID");
  return prisma.$transaction(async (db) => {
    await db.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${credential.userId} FOR UPDATE`;
    const user = await db.user.findUnique({ where: { id: credential.userId } });
    if (!user || user.authVersion !== credential.user.authVersion) throw new WebAuthnError("UNAUTHORIZED");
    const updated = await db.webAuthnCredential.updateMany({
      where: { id: credential.id, counter: credential.counter },
      data: { counter: BigInt(nextCounter), lastUsedAt: new Date(), credentialBackedUp: verification.authenticationInfo.credentialBackedUp },
    });
    if (updated.count !== 1) throw new WebAuthnError("CONFLICT", "Passkey was used concurrently; try again");
    return user;
  });
}

async function replaceSecuritySession(db: Prisma.TransactionClient, userId: string) {
  const user = await db.user.update({ where: { id: userId }, data: { authVersion: { increment: 1 } } });
  await db.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  return { user, tokens: await insertAuthSession(db, user.id, user.authVersion) };
}

export async function removeWebAuthnCredential(userId: string, sessionId: string, id: string, password: string, factor?: string) {
  const binding = await authorizeOAuthLink(userId, sessionId, password, factor);
  return prisma.$transaction((db) => removeBoundWebAuthnCredential(db, binding, id));
}

export async function removeBoundWebAuthnCredential(db: Prisma.TransactionClient, binding: OAuthSessionBinding, id: string) {
  await lockOAuthSession(db, binding);
  const removed = await db.webAuthnCredential.deleteMany({ where: { id, userId: binding.userId } });
  if (removed.count !== 1) throw new WebAuthnError("INVALID", "Passkey not found");
  return replaceSecuritySession(db, binding.userId);
}
