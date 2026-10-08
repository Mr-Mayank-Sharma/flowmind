import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

export function fixtureAuthorizationCode(authorize: URL, email: string, subject: string): string {
  return Buffer.from(new URLSearchParams({
    provider: authorize.hostname === "accounts.google.com" ? "google" : "github",
    email, subject, challenge: authorize.searchParams.get("code_challenge") ?? "",
    redirect: authorize.searchParams.get("redirect_uri") ?? "", nonce: randomUUID(),
  }).toString()).toString("base64url");
}

export function installOAuthHttpFixture(): void {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.DATABASE_URL, "postgresql://flowmind_test:flowmind_test_local_only@127.0.0.1:55321/flowmind_test");
  assert.equal(process.env.APP_URL, "http://localhost:53000");
  for (const provider of ["GOOGLE", "GITHUB"]) {
    process.env[`${provider}_CLIENT_ID`] = "browser-fixture-client";
    process.env[`${provider}_CLIENT_SECRET`] = "browser-fixture-secret";
  }
  const realFetch = globalThis.fetch;
  const consumed = new Set<string>();
  const tokens = new Map<string, URLSearchParams>();
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
    assert.equal(init?.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    const tokenProvider = url.href === "https://oauth2.googleapis.com/token" ? "google"
      : url.href === "https://github.com/login/oauth/access_token" ? "github" : null;
    if (tokenProvider) {
      assert.equal(init.method, "POST");
      assert.ok(init.body instanceof URLSearchParams);
      const code = init.body.get("code") ?? "";
      assert.ok(code && !consumed.has(code));
      const identity = new URLSearchParams(Buffer.from(code, "base64url").toString("utf8"));
      assert.equal(identity.get("provider"), tokenProvider);
      assert.match(identity.get("email") ?? "", /^oauth-browser-[a-f0-9-]+@integration\.flowmind\.test$/);
      assert.ok(identity.get("subject"));
      assert.equal(init.body.get("client_id"), "browser-fixture-client");
      assert.equal(init.body.get("client_secret"), "browser-fixture-secret");
      assert.equal(init.body.get("grant_type"), "authorization_code");
      assert.equal(init.body.get("redirect_uri"), `${process.env.APP_URL}/auth/callback/${tokenProvider}`);
      assert.equal(init.body.get("redirect_uri"), identity.get("redirect"));
      assert.equal(createHash("sha256").update(init.body.get("code_verifier") ?? "").digest("base64url"), identity.get("challenge"));
      consumed.add(code);
      const token = randomUUID();
      tokens.set(token, identity);
      return Response.json({ access_token: token, token_type: "bearer" });
    }
    const identity = tokens.get(new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "");
    assert.ok(identity, "Unknown fixture provider credential");
    if (url.href === "https://openidconnect.googleapis.com/v1/userinfo") {
      assert.equal(identity.get("provider"), "google");
      return Response.json({ sub: identity.get("subject"), email: identity.get("email"), email_verified: true, name: "OAuth browser fixture" });
    }
    assert.equal(identity.get("provider"), "github");
    if (url.href === "https://api.github.com/user") return Response.json({ id: Number(identity.get("subject")), login: "fixture-not-an-email", email: null });
    assert.equal(url.href, "https://api.github.com/user/emails?per_page=100", "Unexpected external request in browser fixture");
    return Response.json([{ email: identity.get("email"), primary: true, verified: true }]);
  };
}
