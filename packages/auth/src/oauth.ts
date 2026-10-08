import { createHash } from "node:crypto";
import { prisma, Prisma } from "@flowmind/db";
import { emailSchema } from "@flowmind/shared";

export type OAuthProvider = "google" | "github";

export class OAuthError extends Error {
  constructor(public readonly reason: "CONFIGURATION" | "IDENTITY" | "LINK_REQUIRED", message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

export function oauthClient(provider: OAuthProvider) {
  if (provider === "google") return {
    clientId: process.env.GOOGLE_CLIENT_ID || "", clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token",
    userUrl: "https://openidconnect.googleapis.com/v1/userinfo", scopes: "openid email profile",
  };
  if (provider === "github") return {
    clientId: process.env.GITHUB_CLIENT_ID || "", clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
    authorizeUrl: "https://github.com/login/oauth/authorize", tokenUrl: "https://github.com/login/oauth/access_token",
    userUrl: "https://api.github.com/user", scopes: "read:user user:email",
  };
  throw new OAuthError("CONFIGURATION", "Unsupported sign-in provider");
}

function configuredClient(provider: OAuthProvider) {
  const client = oauthClient(provider);
  if (!client.clientId || !client.clientSecret) throw new OAuthError("CONFIGURATION", "Sign-in provider is not configured");
  return client;
}

export function oauthAuthorizationUrl(provider: OAuthProvider, redirectUri: string, state: string, verifier: string): string {
  const client = configuredClient(provider);
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: redirectUri, response_type: "code", scope: client.scopes,
    state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  return `${client.authorizeUrl}?${params}`;
}

function identityError(): OAuthError {
  return new OAuthError("IDENTITY", "Provider verification failed. Restart sign in with a verified email address.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw identityError();
  return value as Record<string, unknown>;
}

async function providerJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, redirect: "error" });
  if (!response.ok || !response.body) { await response.body?.cancel(); throw identityError(); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 65_536) throw identityError();
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { await reader.cancel(); reader.releaseLock(); }
}

interface OAuthIdentity {
  provider: OAuthProvider;
  subject: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface OAuthCodeInput {
  provider: OAuthProvider;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export async function exchangeOAuthIdentity(input: OAuthCodeInput): Promise<OAuthIdentity> {
  const client = configuredClient(input.provider);
  const signal = AbortSignal.timeout(10_000);
  try {
    const token = record(await providerJson(client.tokenUrl, {
      method: "POST", signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: input.code, client_id: client.clientId,
        client_secret: client.clientSecret, redirect_uri: input.redirectUri, code_verifier: input.codeVerifier }),
    }));
    if (token.error || typeof token.access_token !== "string" || !token.access_token || token.access_token.length > 4096
      || typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer") throw identityError();
    const request = { signal, headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json", "User-Agent": "FlowMind" } };
    const profile = record(await providerJson(client.userUrl, request));
    let subject: string;
    let email: unknown;
    if (input.provider === "google") {
      if (typeof profile.sub !== "string" || !profile.sub || profile.sub.length > 255 || profile.email_verified !== true) throw identityError();
      subject = profile.sub;
      email = profile.email;
    } else {
      if (typeof profile.id !== "number" || !Number.isSafeInteger(profile.id) || profile.id <= 0) throw identityError();
      subject = String(profile.id);
      const addresses = await providerJson("https://api.github.com/user/emails?per_page=100", request);
      if (!Array.isArray(addresses)) throw identityError();
      const primary = addresses.map(record).filter((entry) => entry.primary === true && entry.verified === true);
      if (primary.length !== 1) throw identityError();
      email = primary[0]!.email;
    }
    const parsedEmail = emailSchema.safeParse(email);
    if (!parsedEmail.success) throw identityError();
    const avatar = input.provider === "google" ? profile.picture : profile.avatar_url;
    return { provider: input.provider, subject, email: parsedEmail.data,
      name: typeof profile.name === "string" ? profile.name.slice(0, 100) : null,
      avatarUrl: typeof avatar === "string" && avatar.length <= 2048 && /^https:\/\//.test(avatar) ? avatar : null };
  } catch { throw identityError(); }
}

function linkRequired(): OAuthError {
  return new OAuthError("LINK_REQUIRED", "Sign in using your existing method before linking this provider. Accounts are never linked by email alone.");
}

export async function userFromOAuthCode(input: OAuthCodeInput) {
  const identity = await exchangeOAuthIdentity(input);
  const where = { provider_providerAccountId: { provider: identity.provider, providerAccountId: identity.subject } };
  const existing = await prisma.account.findUnique({ where, include: { user: true } });
  if (existing) {
    if (!existing.verifiedAt) throw linkRequired();
    return existing.user;
  }
  try {
    return await prisma.$transaction(async (db) => {
      if (await db.user.findUnique({ where: { email: identity.email } })) throw linkRequired();
      return db.user.create({ data: {
        email: identity.email, name: identity.name, avatarUrl: identity.avatarUrl,
        accounts: { create: { provider: identity.provider, providerAccountId: identity.subject, verifiedAt: new Date() } },
      } });
    });
  } catch (error) {
    const emailAlreadyPresent = error instanceof OAuthError && error.reason === "LINK_REQUIRED";
    const concurrentInsert = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
    if (!emailAlreadyPresent && !concurrentInsert) throw error;
    const winner = await prisma.account.findUnique({ where, include: { user: true } });
    if (!winner?.verifiedAt) throw linkRequired();
    return winner.user;
  }
}
