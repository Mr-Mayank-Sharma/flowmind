import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@flowmind/db";
import { oauthAuthorizationUrl, type OAuthProvider, type OAuthLinkBinding, type OAuthSecurityBinding } from "@flowmind/auth";
import { TRPCError } from "@trpc/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import { appOrigin, isBrowserAuth } from "./browser-auth";

const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function requireBrowser(req: FastifyRequest): void {
  if (!isBrowserAuth(req)) throw new TRPCError({ code: "FORBIDDEN", message: "OAuth sign in requires a trusted browser" });
}

function attemptCookie(state: string): string { return `flowmind_oauth_${state}`; }

function setAttemptCookie(reply: FastifyReply, state: string, verifier: string | null): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header("Cache-Control", "no-store");
  reply.header("Set-Cookie", `${attemptCookie(state)}=${verifier ?? ""}; Path=/trpc/auth.ssoCallback; Max-Age=${verifier ? 600 : 0}; HttpOnly; SameSite=Lax${secure}`);
}

export async function startOAuthAttempt(ctx: { req: FastifyRequest; res: FastifyReply }, provider: OAuthProvider, binding?: OAuthLinkBinding, action?: OAuthSecurityBinding["action"]) {
  requireBrowser(ctx.req);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const redirectUri = `${appOrigin()}/auth/callback/${provider}`;
  const url = oauthAuthorizationUrl(provider, redirectUri, state, verifier);
  await prisma.oAuthAttempt.create({ data: {
    stateHash: hash(state), bindingHash: hash(verifier), provider, redirectUri, expiresAt: new Date(Date.now() + 600_000),
    ...(binding ? { purpose: action ? "security" : "link", sessionId: binding.sessionId, authVersion: binding.authVersion, accountId: binding.accountId, securityAction: action,
      targetCredentialId: "targetCredentialId" in binding && typeof binding.targetCredentialId === "string" ? binding.targetCredentialId : undefined } : {}),
  } });
  setAttemptCookie(ctx.res, state, verifier);
  return { url };
}

export async function consumeOAuthAttempt(ctx: { req: FastifyRequest; res: FastifyReply; userId?: string | null; authSessionId?: string | null }, state: string, provider: OAuthProvider, purpose: "login" | "link" | "security" = "login") {
  requireBrowser(ctx.req);
  const invalid = () => new TRPCError({ code: purpose === "login" ? "UNAUTHORIZED" : "FORBIDDEN", message: "Invalid, expired or already used sign-in request. Restart sign in." });
  if (!STATE_PATTERN.test(state)) throw invalid();
  const name = `${attemptCookie(state)}=`;
  const cookies = (ctx.req.headers.cookie ?? "").split(";").map((value) => value.trim()).filter((value) => value.startsWith(name));
  if (cookies.length !== 1) throw invalid();
  const verifier = cookies[0]!.slice(name.length);
  if (!STATE_PATTERN.test(verifier)) throw invalid();
  const redirectUri = `${appOrigin()}/auth/callback/${provider}`;
  const link = purpose !== "login" ? await prisma.oAuthAttempt.findUnique({ where: { stateHash: hash(state) }, include: { session: { include: { user: true } } } }) : null;
  if (purpose !== "login" && (!link?.session || !ctx.userId || link.sessionId !== ctx.authSessionId || link.session.userId !== ctx.userId
    || link.session.revokedAt || link.session.expiresAt <= new Date() || link.authVersion !== link.session.authVersion
    || link.authVersion !== link.session.user.authVersion)) throw invalid();
  const consumed = await prisma.oAuthAttempt.updateMany({
    where: { stateHash: hash(state), bindingHash: hash(verifier), provider, redirectUri, purpose, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (consumed.count !== 1) throw invalid();
  setAttemptCookie(ctx.res, state, null);
  const binding = link?.session && link.authVersion !== null
    ? { userId: link.session.userId, sessionId: link.session.id, authVersion: link.authVersion, ...(link.accountId ? { accountId: link.accountId } : {}) } : null;
  const security: OAuthSecurityBinding | null = binding && link?.accountId && link.securityAction
    ? { ...binding, accountId: link.accountId, action: link.securityAction, targetCredentialId: link.targetCredentialId ?? undefined } : null;
  return { redirectUri, codeVerifier: verifier, link: purpose === "link" ? binding : null, security };
}
