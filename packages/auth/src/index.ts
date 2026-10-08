import bcrypt from "bcryptjs";
import { prisma, Prisma } from "@flowmind/db";
import { emailSchema, OrgRole, Tier, type User, type UserRole } from "@flowmind/shared";
import { createAuthSession, beginAuthSession, completeMfaSession, rotateAuthSession, revokeAccessToken, verifyAccessToken, type AuthTokens } from "./sessions";
import { setupMfaTOTP, verifyMfaTOTP, confirmMfaTOTP, disableMfaTOTP, type MfaLoginChallenge } from "./mfa";
import { userFromOAuthCode, type OAuthCodeInput } from "./oauth";
export * from "./sessions";
export * from "./mfa";
export { OAuthError, oauthClient, oauthAuthorizationUrl, type OAuthProvider } from "./oauth";
export { authorizeOAuthLink, completeOAuthLink, type OAuthLinkBinding } from "./oauth-link";
export { authorizeProviderConfirmation, completeProviderConfirmation, type OAuthSecurityBinding } from "./oauth-security";
export { SamlError, parseSamlConfig, samlConfigHash, samlSpMetadata, buildBoundSamlLoginUrl, verifyBoundSamlResponse, type SamlRequestBinding, type SamlVerifiedIdentity, type OrgSamlConfig } from "./saml-protocol";
export { linkSamlProof } from "./saml-identity";
import { userFromSamlProof, type SamlIdentityProof } from "./saml-identity";
import { hasPermission, Permission } from "./rbac";
import {
  getWebAuthnAuthOptions,
  registerWebAuthn,
  verifyWebAuthnAuthentication,
  verifyWebAuthnRegistration,
  type WebAuthnAuthenticationResponse,
} from "./webauthn";
export { WebAuthnError, webauthnAuthenticationResponseSchema, webauthnRegistrationResponseSchema, webauthnResponseChallenge, webauthnConfiguration, removeWebAuthnCredential } from "./webauthn";
export type { WebAuthnAuthenticationResponse, WebAuthnRegistrationResponse } from "./webauthn";

const BCRYPT_ROUNDS = 12;

export interface AuthenticatedResult {
  user: Omit<User, "passwordHash">;
  tokens: AuthTokens;
}
export type AuthResult = AuthenticatedResult | MfaLoginChallenge;

async function authenticationResult(user: Prisma.UserGetPayload<Record<string, never>>): Promise<AuthResult> {
  const result = await beginAuthSession(user.id, user.authVersion);
  if ("mfaRequired" in result) return result;
  return { user: {
    id: user.id, email: user.email, name: user.name, avatarUrl: user.avatarUrl,
    role: user.role as UserRole, tier: user.tier as Tier, orgId: user.orgId,
    stripeId: user.stripeId, createdAt: user.createdAt,
  }, tokens: result };
}

function generateTokens(payload: { sub: string; authVersion: number }): Promise<AuthTokens> {
  return createAuthSession(payload.sub, payload.authVersion);
}

const verifyToken = verifyAccessToken;

function hashPassword(password: string): Promise<string> {
  if (password.length < 8 || Buffer.byteLength(password, "utf8") > 72) throw new Error("Password must contain at least 8 characters and at most 72 UTF-8 bytes");
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

function comparePassword(password: string, hash: string): Promise<boolean> {
  if (!password || Buffer.byteLength(password, "utf8") > 72) return Promise.resolve(false);
  return bcrypt.compare(password, hash);
}

export interface RegisterInput {
  email: string;
  password: string;
  name?: string;
}

export class EmailAlreadyRegisteredError extends Error {
  constructor() {
    super("Email already registered");
    this.name = "EmailAlreadyRegisteredError";
  }
}

async function register(input: RegisterInput): Promise<AuthResult> {
  const email = emailSchema.parse(input.email);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new EmailAlreadyRegisteredError();
  const passwordHash = await hashPassword(input.password);
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      name: input.name ?? null,
    },
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && Array.isArray(error.meta?.target) && error.meta.target.includes("email")) {
      throw new EmailAlreadyRegisteredError();
    }
    throw error;
  });

  return authenticationResult(user);
}

export interface LoginInput {
  email: string;
  password: string;
}

async function login(input: LoginInput): Promise<AuthResult> {
  const email = emailSchema.parse(input.email);
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash) {
    throw new Error("Invalid email or password");
  }

  const valid = await comparePassword(input.password, user.passwordHash);
  if (!valid) {
    throw new Error("Invalid email or password");
  }

  return authenticationResult(user);
}

async function refreshAccessToken(refreshToken: string): Promise<AuthTokens> {
  return (await rotateAuthSession(refreshToken)).tokens;
}

const revokeToken = revokeAccessToken;

async function oauth2Login(input: OAuthCodeInput): Promise<AuthResult> {
  return authenticationResult(await userFromOAuthCode(input));
}

async function samlSSOLogin(proof: SamlIdentityProof): Promise<AuthResult> {
  return authenticationResult(await userFromSamlProof(proof));
}

export interface RbacCheck {
  userId: string;
  orgId: string;
  requiredPermission: Permission;
}

async function enforceRbac(input: RbacCheck): Promise<boolean> {
  const membership = await prisma.orgMember.findUnique({
    where: {
      orgId_userId: {
        orgId: input.orgId,
        userId: input.userId,
      },
    },
  });

  if (!membership) {
    return false;
  }

  return hasPermission(membership.role as unknown as OrgRole, input.requiredPermission);
}

const verifyWebAuthn = verifyWebAuthnRegistration;

async function verifyWebAuthnLogin(credential: WebAuthnAuthenticationResponse, bindingHash: string): Promise<AuthResult> {
  return authenticationResult(await verifyWebAuthnAuthentication(credential, bindingHash));
}

export const AuthService = {
  register,
  login,
  refreshAccessToken,
  revokeToken,
  oauth2Login,
  samlSSOLogin,
  enforceRbac,
  setupMfaTOTP,
  verifyMfaTOTP,
  completeMfaSession,
  confirmMfaTOTP,
  disableMfaTOTP,
  registerWebAuthn,
  verifyWebAuthn,
  getWebAuthnAuthOptions,
  verifyWebAuthnLogin,
  generateTokens,
  verifyToken,
  hashPassword,
  comparePassword,
};
