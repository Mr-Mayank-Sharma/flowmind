import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import { WebAuthnError, webauthnResponseChallenge } from "@flowmind/auth";
import { isBrowserAuth } from "./browser-auth";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cookieName = (challenge: string) => `flowmind_passkey_${challenge}`;

export function requireWebAuthnBrowser(req: FastifyRequest): void {
  if (!isBrowserAuth(req)) throw new TRPCError({ code: "FORBIDDEN", message: "Passkey ceremonies require a trusted browser" });
}

export function newWebAuthnBinding() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, bindingHash: hash(verifier) };
}

export function setWebAuthnCookie(reply: FastifyReply, challenge: string, verifier: string | null): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error("Invalid server passkey challenge");
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  const cookie = `${cookieName(challenge)}=${verifier ?? ""}; Path=/trpc; Max-Age=${verifier ? 300 : 0}; HttpOnly; SameSite=Lax${secure}`;
  const existing = reply.getHeader("set-cookie");
  reply.header("Cache-Control", "no-store");
  reply.header("Set-Cookie", [...(Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : []), cookie]);
}

export function readWebAuthnBinding(req: FastifyRequest, clientDataJSON: string, purpose: "registration" | "authentication") {
  requireWebAuthnBrowser(req);
  let challenge: string;
  try {
    challenge = webauthnResponseChallenge(clientDataJSON, purpose === "registration" ? "webauthn.create" : "webauthn.get");
  } catch (error) {
    if (error instanceof WebAuthnError) throw new TRPCError({ code: "FORBIDDEN", message: "Passkey browser binding is missing or invalid. Start again." });
    throw error;
  }
  const name = `${cookieName(challenge)}=`;
  const cookies = (req.headers.cookie ?? "").split(";").map((value) => value.trim()).filter((value) => value.startsWith(name));
  const verifier = cookies.length === 1 ? cookies[0]!.slice(name.length) : "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(verifier)) throw new TRPCError({ code: "FORBIDDEN", message: "Passkey browser binding is missing or invalid. Start again." });
  return { challenge, bindingHash: hash(verifier) };
}
