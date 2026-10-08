import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure, publicProcedure, authenticatedProcedure } from "../middleware/trpc";
import { resolveEffectiveTier } from "../lib/effective-tier";
import bcrypt from "bcryptjs";
import { beginAuthSession, completeMfaSession, rotateAuthSession, revokeAuthSession, revokeRefreshToken, InvalidAuthTokenError, EmailAlreadyRegisteredError, MfaError, AuthService, OAuthError, oauthClient, authorizeOAuthLink, completeOAuthLink, authorizeProviderConfirmation, completeProviderConfirmation, confirmProviderMfaEnrollment, SamlError, parseSamlConfig, linkSamlProof, WebAuthnError, webauthnAuthenticationResponseSchema, webauthnRegistrationResponseSchema } from "@flowmind/auth";
import { emailSchema } from "@flowmind/shared";
import crypto from "crypto";
import { sendMail, smtpConfigured } from "../lib/mailer";
import { getStateStore } from "../lib/redis";
import { authResponse, isBrowserAuth, readRefreshCookie, setRefreshCookie } from "../lib/browser-auth";
import { startOAuthAttempt, consumeOAuthAttempt } from "../lib/oauth-attempt";
import { startSamlAttempt, consumeSamlAttempt, samlAcsUrl, samlApiOrigin } from "../lib/saml-attempt";
import { removeWebAuthnCredential } from "@flowmind/auth";
import { newWebAuthnBinding, readWebAuthnBinding, requireWebAuthnBrowser, setWebAuthnCookie } from "../lib/webauthn-attempt";

const authTransportProcedure = publicProcedure.use(({ ctx, next }) => {
  isBrowserAuth(ctx.req);
  ctx.res.header("Cache-Control", "no-store");
  return next();
});

const stateStore = getStateStore();

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;

async function clearLoginAttempts(key: string): Promise<void> {
  await stateStore.del(`auth:login-count:${key}`);
}

async function mfaAction<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) {
    if (!(error instanceof MfaError)) throw error;
    throw new TRPCError({ code: error.reason === "CONFLICT" ? "CONFLICT" : error.reason === "REAUTHENTICATION" ? "FORBIDDEN" : "BAD_REQUEST", message: error.message });
  }
}

const passwordInput = z.string().min(1).max(72).refine((value) => Buffer.byteLength(value, "utf8") <= 72, "Password must be at most 72 UTF-8 bytes");
const mfaSecurityInput = z.object({ currentPassword: passwordInput, token: z.string().trim().min(1).max(64) });

async function oauthAction<T>(operation: () => Promise<T>, identityCode: "UNAUTHORIZED" | "FORBIDDEN" = "UNAUTHORIZED"): Promise<T> {
  try { return await operation(); } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    throw new TRPCError({ code: error.reason === "LINK_REQUIRED" ? "CONFLICT" : error.reason === "CONFIGURATION" ? "PRECONDITION_FAILED" : identityCode, message: error.message });
  }
}

async function samlAction<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) {
    if (!(error instanceof SamlError)) throw error;
    throw new TRPCError({ code: error.reason === "LINK_REQUIRED" ? "CONFLICT" : error.reason === "CONFIGURATION" ? "PRECONDITION_FAILED" : "FORBIDDEN", message: error.message });
  }
}

async function webauthnAction<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) {
    if (!(error instanceof WebAuthnError)) throw error;
    const code = error.reason === "UNAUTHORIZED" ? "UNAUTHORIZED" : error.reason === "CONFLICT" ? "CONFLICT" : "BAD_REQUEST";
    throw new TRPCError({ code, message: error.message });
  }
}

const samlOrgInput = z.object({ orgId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const passkeySecurityInput = z.object({ currentPassword: passwordInput, token: z.string().trim().min(1).max(64).optional() }).strict();

async function limitPasskeyAttempts(ip: string, operation: "options" | "verify") {
  if (await stateStore.incr(`auth:passkey:${operation}:${ip}`, LOGIN_WINDOW_MS) > 30) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many passkey attempts. Try again later." });
  }
}

export const authRouter = router({
  register: authTransportProcedure
    .input(z.object({ email: emailSchema, password: passwordInput.refine((value) => value.length >= 8, "Password must have at least 8 characters"), name: z.string().max(100).optional() }))
    .mutation(async ({ input, ctx }) => {
      const result = await AuthService.register(input).catch((error: unknown) => {
        if (error instanceof EmailAlreadyRegisteredError) throw new TRPCError({ code: "CONFLICT", message: error.message });
        throw error;
      });
      if ("mfaRequired" in result) return result;
      const { user, tokens } = result;
      return authResponse(ctx, { id: user.id, email: user.email, name: user.name, role: user.role, tier: user.tier }, tokens);
    }),

  login: authTransportProcedure
    .input(z.object({ email: emailSchema, password: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      const key = `${ctx.req.ip}:${input.email}`;
      const attempt = await stateStore.incr(`auth:login-count:${key}`, LOGIN_WINDOW_MS);
      if (attempt > MAX_LOGIN_ATTEMPTS) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many login attempts. Try again later." });
      }

      const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
      if (!user || !user.passwordHash) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      const valid = await bcrypt.compare(input.password, user.passwordHash);
      if (!valid) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      const tokens = await beginAuthSession(user.id, user.authVersion);
      if (!("mfaRequired" in tokens)) await clearLoginAttempts(key);
      return authResponse(ctx, {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          tier: await resolveEffectiveTier(ctx.prisma, user.id),
      }, tokens);
    }),

  completeMfa: authTransportProcedure
    .input(z.object({ challengeToken: z.string().max(200), code: z.string().trim().min(1).max(64) }))
    .mutation(async ({ input, ctx }) => {
      const { user, tokens } = await mfaAction(() => completeMfaSession(input.challengeToken, input.code));
      await clearLoginAttempts(`${ctx.req.ip}:${user.email.toLowerCase()}`);
      return authResponse(ctx, { id: user.id, email: user.email, name: user.name, role: user.role, tier: await resolveEffectiveTier(ctx.prisma, user.id) }, tokens);
    }),

  me: protectedProcedure
    .query(async ({ ctx }) => {
      const user = await ctx.prisma.user.findUnique({ where: { id: ctx.userId! } });
      if (!user) throw new TRPCError({ code: "NOT_FOUND" });
      return {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tier: await resolveEffectiveTier(ctx.prisma, user.id),
      };
    }),

  refresh: authTransportProcedure
    .input(z.object({ refreshToken: z.string().max(4096).optional() }).default({}))
    .mutation(async ({ input, ctx }) => {
      const browser = isBrowserAuth(ctx.req);
      try {
        const refreshToken = browser ? readRefreshCookie(ctx.req) : input.refreshToken;
        if (!refreshToken) throw new InvalidAuthTokenError();
        const { user, tokens } = await rotateAuthSession(refreshToken);
        return authResponse(ctx, {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            tier: await resolveEffectiveTier(ctx.prisma, user.id),
        }, tokens);
      } catch (error) {
        if (!(error instanceof InvalidAuthTokenError)) throw error;
        if (browser) setRefreshCookie(ctx.res, null);
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid or expired refresh token" });
      }
    }),

  logout: authTransportProcedure.mutation(async ({ ctx }) => {
    if (isBrowserAuth(ctx.req)) {
      const cookie = readRefreshCookie(ctx.req);
      if (cookie) await revokeRefreshToken(cookie);
      setRefreshCookie(ctx.res, null);
    }
    if (ctx.userId && ctx.authSessionId) await revokeAuthSession(ctx.authSessionId, ctx.userId);
    return { success: true };
  }),

  ssoUrl: authTransportProcedure
    .input(z.object({ provider: z.enum(["google", "github"]) }))
    .mutation(({ input, ctx }) => oauthAction(() => startOAuthAttempt(ctx, input.provider))),

  ssoCallback: authTransportProcedure
    .input(z.object({
      provider: z.enum(["google", "github"]),
      purpose: z.enum(["login", "link", "security"]).default("login"),
      code: z.string().min(1).max(4096).optional(),
      state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      error: z.string().min(1).max(200).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (input.purpose !== "login" && (!ctx.userId || !ctx.authSessionId)) throw new TRPCError({ code: "UNAUTHORIZED" });
      const attempt = await consumeOAuthAttempt(ctx, input.state, input.provider, input.purpose);
      if (input.error || !input.code) throw new TRPCError({ code: "BAD_REQUEST", message: "Provider sign in was cancelled or denied. Restart sign in." });
      const exchange = { provider: input.provider, code: input.code, redirectUri: attempt.redirectUri, codeVerifier: attempt.codeVerifier };
      if (input.purpose === "security") {
        if (!attempt.security) throw new TRPCError({ code: "FORBIDDEN" });
        const passkeyBinding = attempt.security.action === "passkey_enroll" ? newWebAuthnBinding() : undefined;
        const result = await webauthnAction(() => oauthAction(() => mfaAction(() => completeProviderConfirmation(exchange, attempt.security!, passkeyBinding?.bindingHash)), "FORBIDDEN"));
        if (result.kind === "mfa_enrollment") return result;
        if (result.kind === "passkey_enrollment") {
          if (!passkeyBinding) throw new TRPCError({ code: "FORBIDDEN" });
          setWebAuthnCookie(ctx.res, result.options.challenge, passkeyBinding.verifier);
          return result;
        }
        if (result.kind === "provider_link") {
          const next = await oauthAction(() => startOAuthAttempt(ctx, result.provider, result.binding), "FORBIDDEN");
          return { kind: "provider_link" as const, provider: result.provider, url: next.url };
        }
        const { user, tokens } = result;
        return { kind: "complete" as const, ...authResponse(ctx, { id: user.id, email: user.email, name: user.name, role: user.role, tier: await resolveEffectiveTier(ctx.prisma, user.id) }, tokens) };
      }
      const result = attempt.link
        ? await oauthAction(() => mfaAction(() => completeOAuthLink(exchange, attempt.link!)), "FORBIDDEN")
        : await oauthAction(() => AuthService.oauth2Login(exchange));
      if ("mfaRequired" in result) return result;
      const { user, tokens } = result;
      return authResponse(ctx, { id: user.id, email: user.email, name: user.name, role: user.role, tier: await resolveEffectiveTier(ctx.prisma, user.id) }, tokens);
    }),

  startProviderConfirmation: authenticatedProcedure
    .input(z.discriminatedUnion("action", [
      z.object({ provider: z.enum(["google", "github"]), action: z.enum(["mfa_enroll", "mfa_disable", "link_google", "link_github", "passkey_enroll"]), token: z.string().trim().min(1).max(64).optional() }).strict(),
      z.object({ provider: z.enum(["google", "github"]), action: z.literal("passkey_remove"), targetCredentialId: z.string().uuid(), token: z.string().trim().min(1).max(64).optional() }).strict(),
    ]))
    .mutation(async ({ input, ctx }) => {
      if (!isBrowserAuth(ctx.req) || !ctx.authSessionId) throw new TRPCError({ code: "FORBIDDEN", message: "Provider confirmation requires a trusted browser session" });
      const binding = await oauthAction(() => mfaAction(() => authorizeProviderConfirmation(ctx.userId!, ctx.authSessionId!, input.provider, input.action, input.token, "targetCredentialId" in input ? input.targetCredentialId : undefined)), "FORBIDDEN");
      return oauthAction(() => startOAuthAttempt(ctx, input.provider, binding, binding.action), "FORBIDDEN");
    }),

  confirmProviderMfa: authenticatedProcedure
    .input(z.object({ enrollmentToken: z.string().min(1).max(200), token: z.string().trim().regex(/^\d{6}$/) }))
    .mutation(async ({ input, ctx }) => {
      if (!isBrowserAuth(ctx.req) || !ctx.authSessionId) throw new TRPCError({ code: "FORBIDDEN", message: "Provider confirmation requires a trusted browser session" });
      ctx.res.header("Cache-Control", "no-store");
      const { user, tokens, recoveryCodes } = await oauthAction(() => mfaAction(() => confirmProviderMfaEnrollment(ctx.userId!, ctx.authSessionId!, input.enrollmentToken, input.token)), "FORBIDDEN");
      return { ...authResponse(ctx, { id: user.id, email: user.email, name: user.name, role: user.role, tier: await resolveEffectiveTier(ctx.prisma, user.id) }, tokens), recoveryCodes };
    }),

  linkProvider: authenticatedProcedure
    .input(z.object({ provider: z.enum(["google", "github"]), currentPassword: passwordInput, token: z.string().trim().min(1).max(64).optional() }))
    .mutation(async ({ input, ctx }) => {
      if (!isBrowserAuth(ctx.req) || !ctx.authSessionId) throw new TRPCError({ code: "FORBIDDEN", message: "Provider linking requires a trusted browser session" });
      const binding = await mfaAction(() => authorizeOAuthLink(ctx.userId!, ctx.authSessionId!, input.currentPassword, input.token));
      return oauthAction(() => startOAuthAttempt(ctx, input.provider, binding));
    }),

  linkedProviders: authenticatedProcedure.query(async ({ ctx }) => {
    ctx.res.header("Cache-Control", "no-store");
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.userId! }, select: { passwordHash: true, mfaEnabled: true, accounts: { select: { provider: true, verifiedAt: true } } } });
    return { passwordAvailable: !!user.passwordHash, mfaEnabled: user.mfaEnabled,
      providers: ([{ id: "google", name: "Google" }, { id: "github", name: "GitHub" }] as const).map((provider) => {
        const client = oauthClient(provider.id);
        const accounts = user.accounts.filter((account) => account.provider === provider.id);
        return { ...provider, configured: !!client.clientId && !!client.clientSecret, linked: accounts.some((account) => !!account.verifiedAt), legacy: accounts.some((account) => !account.verifiedAt) };
      }),
    };
  }),

  ssoProviders: publicProcedure
    .query(async () => {
      return ([{ id: "google", name: "Google" }, { id: "github", name: "GitHub" }] as const).filter(({ id }) => {
        const client = oauthClient(id);
        return !!client.clientId && !!client.clientSecret;
      });
    }),

  requestPasswordReset: publicProcedure
    .input(z.object({ email: emailSchema }))
    .mutation(async ({ input, ctx }) => {
      const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
      if (!user || !user.passwordHash) {
        return { success: true, message: "If an account exists, a reset link has been sent" };
      }

      const token = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

      await ctx.prisma.user.update({
        where: { id: user.id },
        data: { passwordResetToken: tokenHash, passwordResetExpiresAt: expiresAt },
      });

      const resetUrl = `${process.env.APP_URL ?? "http://localhost:3000"}/reset-password?token=${token}`;

      const sent = await sendMail({
        to: user.email,
        subject: "FlowMind password reset",
        text: `Reset your FlowMind password:\n${resetUrl}\n\nThis link expires in 1 hour.`,
      });

      if (!sent) {
        ctx.req.log.info?.(
          { email: user.email, smtpConfigured },
          "Password reset requested but email could not be delivered",
        );
      }

      return { success: true, message: "If an account exists, a reset link has been sent" };
    }),

  resetPassword: publicProcedure
    .input(z.object({ token: z.string().max(256), newPassword: passwordInput.refine((value) => value.length >= 8, "Password must contain at least 8 characters") }))
    .mutation(async ({ input, ctx }) => {
      const tokenHash = crypto.createHash("sha256").update(input.token).digest("hex");
      const user = await ctx.prisma.user.findFirst({
        where: { passwordResetToken: tokenHash, passwordResetExpiresAt: { gt: new Date() } },
      });

      if (!user) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid or expired reset token" });
      }

      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      await ctx.prisma.$transaction(async (db) => {
        const changed = await db.user.updateMany({
          where: { id: user.id, passwordResetToken: tokenHash, passwordResetExpiresAt: { gt: new Date() } },
          data: { passwordHash, passwordResetToken: null, passwordResetExpiresAt: null, authVersion: { increment: 1 } },
        });
        if (changed.count !== 1) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid or expired reset token" });
        await db.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      });

      return { success: true };
    }),

  changePassword: authenticatedProcedure
    .input(z.object({ currentPassword: passwordInput, newPassword: passwordInput.refine((value) => value.length >= 8, "Password must contain at least 8 characters") }))
    .mutation(async ({ input, ctx }) => {
      const user = await ctx.prisma.user.findUnique({ where: { id: ctx.userId! } });
      if (!user || !user.passwordHash) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No password set for this account" });
      }
      const valid = await bcrypt.compare(input.currentPassword, user.passwordHash);
      if (!valid) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Current password is incorrect" });
      }
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      await ctx.prisma.$transaction(async (db) => {
        const changed = await db.user.updateMany({
          where: { id: user.id, passwordHash: user.passwordHash, authVersion: user.authVersion },
          data: { passwordHash, passwordResetToken: null, passwordResetExpiresAt: null, authVersion: { increment: 1 } },
        });
        if (changed.count !== 1) throw new TRPCError({ code: "CONFLICT", message: "Credentials changed. Sign in again." });
        await db.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      });
      return { success: true };
    }),

  samlMetadata: publicProcedure
    .input(samlOrgInput)
    .query(async ({ input, ctx }) => {
      const org = await ctx.prisma.org.findUnique({ where: { id: input.orgId } });
      if (!org) throw new TRPCError({ code: "NOT_FOUND" });
      await samlAction(async () => parseSamlConfig(org.samlConfig));
      return { entityId: `urn:flowmind:${org.id}`, acsUrl: samlAcsUrl(), metadataUrl: `${samlApiOrigin()}/auth/saml/metadata/${org.id}` };
    }),

  samlLogin: authTransportProcedure
    .input(samlOrgInput)
    .mutation(async ({ input, ctx }) => {
      return samlAction(() => startSamlAttempt(ctx, input.orgId));
    }),

  samlCallback: authTransportProcedure
    .input(z.object({ state: z.string().max(100), handoffToken: z.string().max(200), purpose: z.enum(["login", "link"]).default("login") }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.purpose === "link" && (!ctx.userId || !ctx.authSessionId)) throw new TRPCError({ code: "UNAUTHORIZED" });
      const attempt = await samlAction(() => consumeSamlAttempt(ctx, input.state, input.handoffToken, input.purpose));
      if (input.purpose === "link") {
        if (!attempt.binding) throw new TRPCError({ code: "FORBIDDEN" });
        const result = await samlAction(() => oauthAction(() => linkSamlProof(attempt.proof, attempt.binding!), "FORBIDDEN"));
        return authResponse(ctx, { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role,
          tier: await resolveEffectiveTier(ctx.prisma, result.user.id) }, result.tokens);
      }
      const result = await samlAction(() => AuthService.samlSSOLogin(attempt.proof));
      if ("mfaRequired" in result) return result;
      return authResponse(ctx, { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role,
        tier: await resolveEffectiveTier(ctx.prisma, result.user.id) }, result.tokens);
    }),

  linkSaml: authenticatedProcedure
    .input(samlOrgInput.extend({ currentPassword: passwordInput, token: z.string().trim().min(1).max(64).optional() }))
    .mutation(async ({ input, ctx }) => {
      if (!isBrowserAuth(ctx.req) || !ctx.authSessionId) throw new TRPCError({ code: "FORBIDDEN" });
      const member = await ctx.prisma.orgMember.findUnique({ where: { orgId_userId: { orgId: input.orgId, userId: ctx.userId! } } });
      if (!member) throw new TRPCError({ code: "FORBIDDEN", message: "Organization membership is required to link an identity" });
      const binding = await mfaAction(() => authorizeOAuthLink(ctx.userId!, ctx.authSessionId!, input.currentPassword, input.token));
      return samlAction(() => startSamlAttempt(ctx, input.orgId, binding));
    }),

  samlOrganizations: authenticatedProcedure.query(async ({ ctx }) => {
    ctx.res.header("Cache-Control", "no-store");
    const members = await ctx.prisma.orgMember.findMany({ where: { userId: ctx.userId! }, select: { role: true,
      org: { select: { id: true, name: true, samlConfig: true, samlIdentities: { where: { userId: ctx.userId! }, select: { id: true } } } } } });
    return members.map(({ role, org }) => ({ id: org.id, name: org.name, role, configured: !!org.samlConfig, linked: org.samlIdentities.length > 0 }));
  }),

  samlSettings: authenticatedProcedure.input(samlOrgInput).query(async ({ input, ctx }) => {
    ctx.res.header("Cache-Control", "no-store");
    const member = await ctx.prisma.orgMember.findUnique({ where: { orgId_userId: { orgId: input.orgId, userId: ctx.userId! } }, include: { org: true } });
    if (member?.role !== "OWNER") throw new TRPCError({ code: "FORBIDDEN", message: "Only org owner can configure SAML" });
    return { config: member.org.samlConfig ? await samlAction(async () => parseSamlConfig(member.org.samlConfig)) : null,
      entityId: `urn:flowmind:${input.orgId}`, acsUrl: samlAcsUrl(), metadataUrl: `${samlApiOrigin()}/auth/saml/metadata/${input.orgId}` };
  }),

  setupSaml: authenticatedProcedure
    .input(z.object({
      orgId: samlOrgInput.shape.orgId,
      idpEntityId: z.string().min(1).max(1024),
      idpSsoUrl: z.string().min(1).max(2048),
      idpCertificate: z.string().min(1).max(16_384),
      attributeMapping: z.object({
        email: z.string().min(1).max(200).default("email"),
        name: z.string().min(1).max(200).default("name"),
      }).strict().optional(),
    }).strict())
    .mutation(async ({ input, ctx }) => {
      const { orgId, ...configuration } = input;
      await ctx.prisma.$transaction(async (db) => {
        await db.$queryRaw`SELECT "id" FROM "orgs" WHERE "id" = ${orgId} FOR UPDATE`;
        const member = await db.orgMember.findUnique({ where: { orgId_userId: { orgId, userId: ctx.userId! } } });
        if (member?.role !== "OWNER") throw new TRPCError({ code: "FORBIDDEN", message: "Only org owner can configure SAML" });
        const config = await samlAction(async () => parseSamlConfig(configuration));
        await db.org.update({ where: { id: orgId }, data: { samlConfig: config } });
      });
      return { success: true };
    }),

  setupMfa: authenticatedProcedure
    .input(z.object({ currentPassword: passwordInput }))
    .mutation(async ({ ctx, input }) => {
      return mfaAction(() => AuthService.setupMfaTOTP(ctx.userId!, input.currentPassword));
    }),

  getMfaStatus: protectedProcedure
    .query(async ({ ctx }) => {
      const user = await ctx.prisma.user.findUnique({
        where: { id: ctx.userId! },
        select: { mfaEnabled: true, mfaPendingExpiresAt: true, passwordHash: true },
      });
      return { enabled: !!user?.mfaEnabled, pendingSetup: !!user?.mfaPendingExpiresAt && user.mfaPendingExpiresAt > new Date(), passwordAvailable: !!user?.passwordHash };
    }),

  webauthnAuthOptions: authTransportProcedure
    .input(z.object({}).strict().default({}))
    .mutation(async ({ ctx }) => {
      requireWebAuthnBrowser(ctx.req);
      await limitPasskeyAttempts(ctx.req.ip, "options");
      const binding = newWebAuthnBinding();
      const options = await AuthService.getWebAuthnAuthOptions(binding.bindingHash);
      setWebAuthnCookie(ctx.res, options.challenge, binding.verifier);
      return options;
    }),

  verifyMfa: authenticatedProcedure
    .input(mfaSecurityInput)
    .mutation(async ({ input, ctx }) => {
      return mfaAction(() => AuthService.verifyMfaTOTP(ctx.userId!, input.currentPassword, input.token));
    }),

  confirmMfa: authenticatedProcedure
    .input(mfaSecurityInput)
    .mutation(async ({ input, ctx }) => {
      isBrowserAuth(ctx.req);
      const { recoveryCodes, tokens } = await mfaAction(() => AuthService.confirmMfaTOTP(ctx.userId!, input.currentPassword, input.token));
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.userId! }, select: { id: true, email: true, name: true, role: true, tier: true } });
      return { ...authResponse(ctx, { ...user, tier: await resolveEffectiveTier(ctx.prisma, ctx.userId!) }, tokens), recoveryCodes };
    }),

  disableMfa: authenticatedProcedure
    .input(mfaSecurityInput)
    .mutation(async ({ ctx, input }) => {
      isBrowserAuth(ctx.req);
      const { tokens } = await mfaAction(() => AuthService.disableMfaTOTP(ctx.userId!, input.currentPassword, input.token));
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.userId! }, select: { id: true, email: true, name: true, role: true, tier: true } });
      return authResponse(ctx, { ...user, tier: await resolveEffectiveTier(ctx.prisma, ctx.userId!) }, tokens);
    }),

  registerWebauthn: authenticatedProcedure
    .input(passkeySecurityInput)
    .mutation(async ({ ctx, input }) => {
      requireWebAuthnBrowser(ctx.req);
      if (!ctx.authSessionId) throw new TRPCError({ code: "UNAUTHORIZED" });
      const binding = newWebAuthnBinding();
      const options = await mfaAction(() => oauthAction(() => AuthService.registerWebAuthn(ctx.userId!, ctx.authSessionId!, input.currentPassword, binding.bindingHash, input.token), "FORBIDDEN"));
      setWebAuthnCookie(ctx.res, options.challenge, binding.verifier);
      return options;
    }),

  verifyWebauthn: authenticatedProcedure
    .input(z.object({ credential: webauthnRegistrationResponseSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      if (!ctx.authSessionId) throw new TRPCError({ code: "UNAUTHORIZED" });
      const binding = readWebAuthnBinding(ctx.req, input.credential.response.clientDataJSON, "registration");
      const result = await webauthnAction(() => oauthAction(() => AuthService.verifyWebAuthn(ctx.userId!, ctx.authSessionId!, input.credential, binding.bindingHash), "FORBIDDEN"));
      const response = authResponse(ctx, { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role,
        tier: await resolveEffectiveTier(ctx.prisma, result.user.id) }, result.tokens);
      setWebAuthnCookie(ctx.res, binding.challenge, null);
      return response;
    }),

  passkeys: authenticatedProcedure.query(async ({ ctx }) => {
    ctx.res.header("Cache-Control", "no-store");
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.userId! }, select: { passwordHash: true, mfaEnabled: true } });
    const credentials = await ctx.prisma.webAuthnCredential.findMany({ where: { userId: ctx.userId! }, orderBy: { createdAt: "asc" },
      select: { id: true, createdAt: true, lastUsedAt: true, credentialDeviceType: true, credentialBackedUp: true } });
    return { passwordAvailable: !!user.passwordHash, mfaEnabled: user.mfaEnabled, credentials };
  }),

  removePasskey: authenticatedProcedure.input(passkeySecurityInput.extend({ id: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    requireWebAuthnBrowser(ctx.req);
    if (!ctx.authSessionId) throw new TRPCError({ code: "UNAUTHORIZED" });
    const result = await webauthnAction(() => mfaAction(() => oauthAction(() => removeWebAuthnCredential(ctx.userId!, ctx.authSessionId!, input.id, input.currentPassword, input.token), "FORBIDDEN")));
    return authResponse(ctx, { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role,
      tier: await resolveEffectiveTier(ctx.prisma, result.user.id) }, result.tokens);
  }),

  verifyWebauthnLogin: authTransportProcedure
    .input(z.object({ credential: webauthnAuthenticationResponseSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      requireWebAuthnBrowser(ctx.req);
      await limitPasskeyAttempts(ctx.req.ip, "verify");
      const binding = readWebAuthnBinding(ctx.req, input.credential.response.clientDataJSON, "authentication");
      const result = await webauthnAction(() => AuthService.verifyWebAuthnLogin(input.credential, binding.bindingHash));
      if ("mfaRequired" in result) {
        setWebAuthnCookie(ctx.res, binding.challenge, null);
        return result;
      }
      const response = authResponse(ctx, {
        id: result.user.id,
        email: result.user.email,
        name: result.user.name,
        role: result.user.role,
        tier: await resolveEffectiveTier(ctx.prisma, result.user.id),
      }, result.tokens);
      setWebAuthnCookie(ctx.res, binding.challenge, null);
      return response;
    }),
});
