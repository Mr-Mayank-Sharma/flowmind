import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "@flowmind/db";
import { buildBoundSamlLoginUrl, parseSamlConfig, samlConfigHash, verifyBoundSamlResponse, SamlError, type OAuthLinkBinding } from "@flowmind/auth";
import { appOrigin, isBrowserAuth } from "./browser-auth";

export const SAML_ACS_PATH = "/auth/saml/acs";
export const SAML_FORM_LIMIT = 400_000;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HANDOFF_PATTERN = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type BrowserContext = { req: FastifyRequest; res: FastifyReply; userId?: string | null; authSessionId?: string | null };

const invalid = () => new SamlError("IDENTITY", "Invalid or expired organization sign-in request. Restart sign in.");

export function samlApiOrigin(): string {
  const url = new URL(process.env.API_URL || "http://localhost:3001");
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || (process.env.NODE_ENV === "production" && url.protocol !== "https:")) throw new SamlError("CONFIGURATION", "API_URL must be the public HTTP(S) API origin, with HTTPS in production");
  return url.origin;
}

export function samlAcsUrl(): string { return `${samlApiOrigin()}${SAML_ACS_PATH}`; }

function requireBrowser(req: FastifyRequest): void {
  if (!isBrowserAuth(req)) throw new TRPCError({ code: "FORBIDDEN", message: "Organization sign in requires a trusted browser" });
}

function attemptCookie(reply: FastifyReply, state: string, verifier: string | null): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header("Cache-Control", "no-store");
  reply.header("Set-Cookie", `flowmind_saml_${state}=${verifier ?? ""}; Path=/trpc/auth.samlCallback; Max-Age=${verifier ? 600 : 0}; HttpOnly; SameSite=Lax${secure}`);
}

function encryptionKey(): Buffer {
  if (!process.env.ENCRYPTION_KEY && process.env.NODE_ENV === "production") throw new SamlError("CONFIGURATION", "ENCRYPTION_KEY is required for organization sign in");
  return createHash("sha256").update(process.env.ENCRYPTION_KEY || "flowmind-dev-encryption-key").digest();
}

function encryptResponse(attemptId: string, response: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`flowmind:saml:${attemptId}`));
  const encrypted = Buffer.concat([cipher.update(response, "utf8"), cipher.final()]);
  return "saml:v1:" + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function decryptResponse(attemptId: string, ciphertext: string): string {
  try {
    if (!ciphertext.startsWith("saml:v1:")) throw invalid();
    const bytes = Buffer.from(ciphertext.slice(8), "base64");
    if (bytes.length < 29) throw invalid();
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(`flowmind:saml:${attemptId}`));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch { throw invalid(); }
}

export async function startSamlAttempt(ctx: BrowserContext, orgId: string, binding?: OAuthLinkBinding) {
  requireBrowser(ctx.req);
  const org = await prisma.org.findUnique({ where: { id: orgId } });
  if (!org) throw invalid();
  const config = parseSamlConfig(org.samlConfig);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const attempt = await prisma.samlAttempt.create({ data: {
    orgId, requestId: `_${randomBytes(32).toString("base64url")}`, stateHash: hash(state), bindingHash: hash(verifier),
    configHash: samlConfigHash(config), acsUrl: samlAcsUrl(), expiresAt: new Date(Date.now() + 600_000),
    ...(binding ? { purpose: "link", sessionId: binding.sessionId, authVersion: binding.authVersion } : {}),
  } });
  const url = await buildBoundSamlLoginUrl(config, { orgId, requestId: attempt.requestId, createdAt: attempt.createdAt, acsUrl: attempt.acsUrl }, state);
  attemptCookie(ctx.res, state, verifier);
  return { url, relayState: state };
}

export async function stageSamlResponse(state: string, response: string, origin?: string): Promise<string> {
  if (!STATE_PATTERN.test(state) || !response || response.length > 174_764 || !/^[A-Za-z0-9+/]+={0,2}$/.test(response)) throw invalid();
  const attempt = await prisma.samlAttempt.findUnique({ where: { stateHash: hash(state) }, include: { org: true } });
  if (!attempt || attempt.usedAt || attempt.handoffHash || attempt.expiresAt <= new Date() || attempt.acsUrl !== samlAcsUrl()) throw invalid();
  const config = parseSamlConfig(attempt.org.samlConfig);
  if (samlConfigHash(config) !== attempt.configHash || (origin && origin !== "null" && origin !== new URL(config.idpSsoUrl).origin)) throw invalid();
  const handoffToken = `${attempt.id}.${randomBytes(32).toString("base64url")}`;
  const updated = await prisma.samlAttempt.updateMany({
    where: { id: attempt.id, usedAt: null, handoffHash: null, expiresAt: { gt: new Date() } },
    data: { handoffHash: hash(handoffToken), responseCiphertext: encryptResponse(attempt.id, response),
      handoffExpiresAt: new Date(Math.min(Date.now() + 90_000, attempt.expiresAt.getTime())) },
  });
  if (updated.count !== 1) throw invalid();
  return `${appOrigin()}/auth/saml/callback#${new URLSearchParams({ state, handoffToken })}`;
}

export async function consumeSamlAttempt(ctx: BrowserContext, state: string, handoffToken: string, purpose: "login" | "link") {
  requireBrowser(ctx.req);
  const match = HANDOFF_PATTERN.exec(handoffToken);
  if (!STATE_PATTERN.test(state) || !match) throw invalid();
  const name = `flowmind_saml_${state}=`;
  const cookies = (ctx.req.headers.cookie ?? "").split(";").map((value) => value.trim()).filter((value) => value.startsWith(name));
  if (cookies.length !== 1 || !STATE_PATTERN.test(cookies[0]!.slice(name.length))) throw invalid();
  const attempt = await prisma.samlAttempt.findUnique({ where: { id: match[1]! }, include: { org: true, session: { include: { user: true } } } });
  if (!attempt || attempt.purpose !== purpose || attempt.stateHash !== hash(state) || attempt.bindingHash !== hash(cookies[0]!.slice(name.length))
    || attempt.handoffHash !== hash(handoffToken) || !attempt.responseCiphertext || attempt.acsUrl !== samlAcsUrl()) throw invalid();
  if (purpose === "link" && (!attempt.session || !ctx.userId || attempt.sessionId !== ctx.authSessionId || attempt.session.userId !== ctx.userId
    || attempt.session.revokedAt || attempt.session.expiresAt <= new Date() || attempt.authVersion !== attempt.session.authVersion
    || attempt.authVersion !== attempt.session.user.authVersion)) throw invalid();
  const config = parseSamlConfig(attempt.org.samlConfig);
  if (samlConfigHash(config) !== attempt.configHash) throw invalid();
  const consumed = await prisma.samlAttempt.updateMany({
    where: { id: attempt.id, usedAt: null, purpose, bindingHash: attempt.bindingHash, handoffHash: attempt.handoffHash,
      expiresAt: { gt: new Date() }, handoffExpiresAt: { gt: new Date() } },
    data: { usedAt: new Date(), responseCiphertext: null },
  });
  if (consumed.count !== 1) throw invalid();
  attemptCookie(ctx.res, state, null);
  const identity = await verifyBoundSamlResponse(config, { orgId: attempt.orgId, requestId: attempt.requestId,
    createdAt: attempt.createdAt, acsUrl: attempt.acsUrl }, decryptResponse(attempt.id, attempt.responseCiphertext));
  return { proof: { orgId: attempt.orgId, configHash: attempt.configHash, identity },
    binding: purpose === "link" && attempt.session && attempt.authVersion !== null
      ? { userId: attempt.session.userId, sessionId: attempt.session.id, authVersion: attempt.authVersion } : null };
}
