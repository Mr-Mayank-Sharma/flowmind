import { afterEach, describe, expect, it, vi } from "vitest";
import { webauthnAuthenticationResponseSchema, webauthnConfiguration, webauthnResponseChallenge } from "../webauthn";

afterEach(() => { vi.unstubAllEnvs(); });

describe("passkey boundary parsing", () => {
  it("allows localhost development and exact production HTTPS domain configurations", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("APP_URL", "http://localhost:53000");
    vi.stubEnv("RP_ID", "localhost");
    expect(webauthnConfiguration()).toEqual({ origin: "http://localhost:53000", rpId: "localhost" });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "https://flowmind.example");
    vi.stubEnv("RP_ID", "flowmind.example");
    expect(webauthnConfiguration()).toEqual({ origin: "https://flowmind.example", rpId: "flowmind.example" });
  });

  it.each(["http://127.0.0.1:53000", "https://127.0.0.1", "https://[::1]", "http://flowmind.example",
    "https://user:password@flowmind.example", "https://flowmind.example/path", "https://flowmind.example?query=1",
    "https://flowmind.example#fragment", "file:///tmp/auth", "invalid"])("refuses unusable or ambiguous APP_URL %s", (origin) => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("APP_URL", origin);
    vi.stubEnv("RP_ID", new URL(origin === "invalid" ? "https://flowmind.example" : origin).hostname);
    expect(() => webauthnConfiguration()).toThrow();
  });

  it("requires production HTTPS and exact RP hostname", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "http://localhost:53000");
    vi.stubEnv("RP_ID", "localhost");
    expect(() => webauthnConfiguration()).toThrow(/HTTPS/);
    vi.stubEnv("APP_URL", "https://auth.flowmind.example");
    vi.stubEnv("RP_ID", "flowmind.example");
    expect(() => webauthnConfiguration()).toThrow(/exactly match/);
  });

  it("parses only expected, top-level ceremonies with server-sized challenges", () => {
    const challenge = Buffer.alloc(32, 1).toString("base64url");
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    expect(webauthnResponseChallenge(encode({ type: "webauthn.get", challenge, crossOrigin: false }), "webauthn.get")).toBe(challenge);
    for (const value of [null, [], { type: "webauthn.create", challenge }, { type: "webauthn.get", challenge: "short" },
      { type: "webauthn.get", challenge, crossOrigin: true }, { type: "webauthn.get", challenge, topOrigin: "https://flowmind.example" }]) {
      expect(() => webauthnResponseChallenge(encode(value), "webauthn.get")).toThrow(/Invalid or expired/);
    }
    expect(() => webauthnResponseChallenge("not-json", "webauthn.get")).toThrow();
  });

  it("bounds canonical base64url and excludes caller-owned credential metadata", () => {
    const response = { id: "AQ", rawId: "AQ", type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: "AQ", authenticatorData: "AQ", signature: "AQ", userHandle: "AQ" } };
    expect(webauthnAuthenticationResponseSchema.safeParse(response).success).toBe(true);
    for (const value of ["A", "AR", "AQ=", "AQ/", "A".repeat(1368)]) {
      expect(webauthnAuthenticationResponseSchema.safeParse({ ...response, id: value }).success).toBe(false);
    }
    for (const field of ["challenge", "publicKey", "counter", "transports"]) {
      expect(webauthnAuthenticationResponseSchema.safeParse({ ...response, [field]: "injected" }).success).toBe(false);
    }
    expect(webauthnAuthenticationResponseSchema.safeParse({ ...response, response: { ...response.response, clientDataJSON: "A".repeat(8194) } }).success).toBe(false);
  });
});
