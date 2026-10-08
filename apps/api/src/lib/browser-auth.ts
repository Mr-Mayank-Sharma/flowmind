import { TRPCError } from "@trpc/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthTokens, MfaLoginChallenge } from "@flowmind/auth";

const REFRESH_COOKIE = "flowmind_refresh_v2";

export function appOrigin(): string {
  const configured = process.env.APP_URL || "http://localhost:3000";
  const url = new URL(configured);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error("APP_URL must be an HTTP(S) origin");
  if (process.env.NODE_ENV === "production" && url.protocol !== "https:") throw new Error("Production APP_URL requires HTTPS");
  return url.origin;
}

export function allowedBrowserOrigin(origin: string): boolean {
  return origin === appOrigin();
}

export function readRefreshCookie(req: FastifyRequest): string | undefined {
  const values = (req.headers.cookie ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${REFRESH_COOKIE}=`));
  if (values.length > 1) throw new TRPCError({ code: "BAD_REQUEST", message: "Ambiguous authentication cookie" });
  return values[0]?.slice(REFRESH_COOKIE.length + 1);
}

export function isBrowserAuth(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  const client = req.headers["x-flowmind-client"];
  if (!origin && !client && readRefreshCookie(req) === undefined) return false;
  if (client !== "browser" || !origin || !allowedBrowserOrigin(origin)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Browser authentication requires a trusted Origin and X-FlowMind-Client header" });
  }
  return true;
}

export function setRefreshCookie(reply: FastifyReply, token: string | null): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header("Cache-Control", "no-store");
  reply.header("Set-Cookie", `${REFRESH_COOKIE}=${token ?? ""}; Path=/trpc; Max-Age=${token ? 604800 : 0}; HttpOnly; SameSite=Lax${secure}`);
}

export function authResponse<T>(ctx: { req: FastifyRequest; res: FastifyReply }, user: T, tokens: AuthTokens | MfaLoginChallenge) {
  ctx.res.header("Cache-Control", "no-store");
  if ("mfaRequired" in tokens) return tokens;
  if (isBrowserAuth(ctx.req)) {
    setRefreshCookie(ctx.res, tokens.refreshToken);
    return { user, token: tokens.accessToken };
  }
  return { user, token: tokens.accessToken, refreshToken: tokens.refreshToken };
}
