import { test, expect, type Page } from "./fixtures";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { prisma } from "../packages/db/src";
import { fixtureAuthorizationCode } from "./oauth-http-fixture";
import { totp } from "../apps/api/src/__integration__/totp";

let email: string;
let subject: string;
let states: string[];
let networkEvents: string[];
const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test.beforeEach(({ page }) => {
  email = `oauth-browser-${randomUUID()}@integration.flowmind.test`;
  subject = String(randomInt(1, 281_474_976_710_655));
  states = [];
  networkEvents = [];
  const safePath = (url: string) => new URL(url).pathname;
  page.on("request", (req) => {
    if (req.isNavigationRequest() || safePath(req.url()).startsWith("/trpc/auth.")) networkEvents.push(`request ${req.method()} ${safePath(req.url())}`);
  });
  page.on("response", (res) => {
    if (res.request().isNavigationRequest() || safePath(res.url()).startsWith("/trpc/auth.")) networkEvents.push(`response ${res.status()} ${safePath(res.url())}`);
  });
  page.on("requestfailed", (req) => networkEvents.push(`failed ${safePath(req.url())}`));
});
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    console.error(networkEvents.join("\n"));
    await testInfo.attach("sanitized-network", { body: networkEvents.join("\n"), contentType: "text/plain" });
  }
  await prisma.account.deleteMany({ where: { user: { email } } });
  await prisma.user.deleteMany({ where: { email } });
  await prisma.oAuthAttempt.deleteMany({ where: { stateHash: { in: states.map(hash) } } });
});
test.afterAll(async () => { await prisma.$disconnect(); });

type ProviderOptions = { missingCookie?: boolean; denied?: boolean; redirect?: string; wrongPkce?: boolean; link?: boolean; security?: boolean; expireAccess?: boolean; wrongSubject?: boolean };

async function prepareProvider(page: Page, provider: "google" | "github", options: ProviderOptions) {
  const authorizePrefix = provider === "google" ? "https://accounts.google.com/o/oauth2/v2/auth" : "https://github.com/login/oauth/authorize";
  let callbackUrl = "";
  await page.route(`${authorizePrefix}?**`, async (route) => {
    const authorize = new URL(route.request().url());
    const state = authorize.searchParams.get("state")!;
    states.push(state);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${process.env.APP_URL}/auth/callback/${provider}`);
    const binding = (await page.context().cookies()).find((cookie) => cookie.name === `flowmind_oauth_${state}`);
    expect(binding).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/trpc/auth.ssoCallback" });
    expect(createHash("sha256").update(binding!.value).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));
    if (options.missingCookie) await page.context().clearCookies({ name: binding!.name });
    if (options.expireAccess) await page.context().clearCookies({ name: "flowmind_token" });
    if (options.wrongPkce) authorize.searchParams.set("code_challenge", "incorrect-fixture-challenge");
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", state);
    callback.searchParams.set(options.denied ? "error" : "code", options.denied ? "private-provider-error" : fixtureAuthorizationCode(authorize, email, options.wrongSubject ? String(Number(subject) + 1) : subject));
    callbackUrl = callback.href;
    await route.fulfill({ status: 200, contentType: "text/html", body: `<a href="${callbackUrl.replaceAll("&", "&amp;")}">Return to FlowMind fixture</a>` });
  }, { times: 1 });
  return async () => {
    await expect(page).toHaveURL(new RegExp(`^${authorizePrefix.replaceAll(".", "\\.")}`));
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/trpc/auth.ssoCallback") && (!(options.link || options.security) || res.status() !== 401)),
      page.getByRole("link", { name: "Return to FlowMind fixture", exact: true }).click(),
    ]);
    return { response, callbackUrl };
  };
}

async function providerSignIn(page: Page, provider: "google" | "github", options: ProviderOptions = {}) {
  const finish = await prepareProvider(page, provider, options);
  if (options.link) await page.getByRole("button", { name: "Continue to provider", exact: true }).click();
  else if (options.security) await page.getByRole("button", { name: "Confirm with provider", exact: true }).click();
  else {
    await page.goto(`/login?redirect=${encodeURIComponent(options.redirect ?? "/pipelines")}`);
    await page.getByRole("button", { name: provider === "google" ? "Google" : "GitHub", exact: true }).click();
  }
  return finish();
}

for (const provider of ["google", "github"] as const) {
  test(`${provider} provider-only passkey changes require exact source proof and a user-triggered device ceremony`, async ({ page, context, request }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
    } });
    const signedIn = await providerSignIn(page, provider, { redirect: "/settings?tab=security" });
    expect(signedIn.response.status()).toBe(200);
    const original = (await signedIn.response.json()).result.data;
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await page.getByRole("button", { name: "Add a passkey", exact: true }).click();
    await expect(page.getByText("Your provider may use its existing session", { exact: false })).toBeVisible();
    const confirmed = await providerSignIn(page, provider, { security: true, expireAccess: true });
    expect(confirmed.response.status()).toBe(200);
    const setup = (await confirmed.response.json()).result.data;
    expect(setup.kind).toBe("passkey_enrollment");
    await expect(page.getByRole("heading", { name: "Add your passkey", exact: true })).toBeVisible();
    expect(await prisma.webAuthnCredential.count({ where: { userId: original.user.id } })).toBe(0);
    const binding = (await context.cookies()).find((cookie) => cookie.name === `flowmind_passkey_${setup.options.challenge}`);
    expect(binding).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/trpc" });
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(setup.options.challenge);
    const verification = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.verifyWebauthn") && response.status() !== 401);
    await context.clearCookies({ name: "flowmind_token" });
    await page.getByRole("button", { name: "Continue with device", exact: true }).click();
    expect((await verification).status()).toBe(200);
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await expect(page.getByText("Device passkey", { exact: true })).toBeVisible();
    expect(await prisma.webAuthnCredential.count({ where: { userId: original.user.id } })).toBe(1);
    expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${original.token}` } })).status()).toBe(401);
    await page.getByRole("button", { name: "Remove passkey", exact: true }).click();
    const denied = await providerSignIn(page, provider, { security: true, wrongSubject: true });
    expect(denied.response.status()).toBe(403);
    await expect(page.getByRole("main").getByRole("alert")).toContainText("original verified identity");
    expect(await prisma.webAuthnCredential.count({ where: { userId: original.user.id } })).toBe(1);
    await page.getByRole("link", { name: "Return to security settings" }).click();
    await page.getByRole("button", { name: "Remove passkey", exact: true }).click();
    const removed = await providerSignIn(page, provider, { security: true, expireAccess: true });
    expect(removed.response.status()).toBe(200);
    expect((await removed.response.json()).result.data.kind).toBe("complete");
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await expect(page.getByText("No passkeys registered.", { exact: true })).toBeVisible();
    expect(await prisma.webAuthnCredential.count({ where: { userId: original.user.id } })).toBe(0);
    expect(await prisma.authSession.count({ where: { userId: original.user.id, revokedAt: null } })).toBe(1);
    expect((await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2")).toMatchObject({ httpOnly: true });
    expect(errors).toEqual([]);
  });

  test(`${provider} provider-only security confirmation enrolls and disables MFA with single-use local proof`, async ({ page, context, request }) => {
    const signedIn = await providerSignIn(page, provider, { redirect: "/settings?tab=security" });
    expect(signedIn.response.status()).toBe(200);
    const original = (await signedIn.response.json()).result.data;
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
    await expect(page.getByText("Your provider may use its existing session", { exact: false })).toBeVisible();
    const confirmed = await providerSignIn(page, provider, { security: true, expireAccess: true });
    expect(confirmed.response.status()).toBe(200);
    const setup = (await confirmed.response.json()).result.data;
    expect(setup.kind).toBe("mfa_enrollment");
    await expect(page.getByRole("heading", { name: "Set up your authenticator" })).toBeVisible();
    await expect(page.getByLabel("Authenticator setup key")).toHaveText(setup.secret);
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(storage).not.toContain(setup.enrollmentToken);
    expect(storage).not.toContain(setup.secret);
    expect(storage).not.toContain("flowmind-oauth-purpose:");
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).mfaEnabled).toBe(false);
    await page.getByLabel("Verification code", { exact: true }).fill(totp(setup.secret));
    await context.clearCookies({ name: "flowmind_token" });
    const completed = page.waitForResponse((res) => res.url().endsWith("/trpc/auth.confirmProviderMfa") && res.status() !== 401);
    await page.getByRole("button", { name: "Verify & Enable", exact: true }).click();
    expect((await completed).status()).toBe(200);
    await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
    const codes = await page.getByRole("list", { name: "Recovery codes" }).locator("li").allTextContents();
    expect(codes).toHaveLength(10);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(codes[0]!);
    expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${original.token}` } })).status()).toBe(401);
    await page.getByRole("button", { name: "I saved my recovery codes" }).click();
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await page.getByRole("button", { name: "Disable authenticator", exact: true }).click();
    await page.getByLabel("Unused authenticator or recovery code").fill("invalid");
    await page.getByRole("button", { name: "Confirm with provider", exact: true }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("unused authenticator");
    await page.getByLabel("Unused authenticator or recovery code").fill(codes[0]!);
    const disabled = await providerSignIn(page, provider, { security: true, expireAccess: true });
    expect(disabled.response.status()).toBe(200);
    expect((await disabled.response.json()).result.data.kind).toBe("complete");
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await expect(page.getByText("Authenticator not enabled", { exact: true })).toBeVisible();
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).mfaEnabled).toBe(false);
    expect(await prisma.authSession.count({ where: { userId: original.user.id, revokedAt: null } })).toBe(1);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: original.user.id } })).toBe(0);
    expect((await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2")).toMatchObject({ httpOnly: true });
  });
}

test("provider-only linking proves the existing source before a second target-provider round trip", async ({ page, request }) => {
  const signedIn = await providerSignIn(page, "google", { redirect: "/settings?tab=security" });
  expect(signedIn.response.status()).toBe(200);
  const original = (await signedIn.response.json()).result.data;
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
  await page.getByRole("button", { name: "Link GitHub", exact: true }).click();
  const finishTarget = await prepareProvider(page, "github", { link: true, expireAccess: true });
  const source = await providerSignIn(page, "google", { security: true });
  expect(source.response.status()).toBe(200);
  await expect(page).toHaveURL(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  const sourceAccount = await prisma.account.findFirstOrThrow({ where: { userId: original.user.id, provider: "google", verifiedAt: { not: null } } });
  const targetState = new URL(page.url()).searchParams.get("state")!;
  expect(await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(states[1]!) } })).toMatchObject({ purpose: "security", securityAction: "link_github", accountId: sourceAccount.id, usedAt: expect.any(Date) });
  expect(await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(targetState) } })).toMatchObject({ purpose: "link", provider: "github", accountId: sourceAccount.id, usedAt: null });
  const linked = await finishTarget();
  expect(linked.response.status()).toBe(200);
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
  await expect(page.getByRole("button", { name: "Link GitHub", exact: true })).toBeDisabled();
  expect(await prisma.account.count({ where: { userId: original.user.id, verifiedAt: { not: null } } })).toBe(2);
  expect(await prisma.authSession.count({ where: { userId: original.user.id, revokedAt: null } })).toBe(1);
  expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${original.token}` } })).status()).toBe(401);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("flowmind-oauth-")))).toEqual([]);
});

test("provider-only confirmation refuses a different subject without upgrading the account or persisting setup", async ({ page }) => {
  const signedIn = await providerSignIn(page, "google", { redirect: "/settings?tab=security" });
  expect(signedIn.response.status()).toBe(200);
  const original = (await signedIn.response.json()).result.data;
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
  await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
  const failed = await providerSignIn(page, "google", { security: true, wrongSubject: true });
  expect(failed.response.status()).toBe(403);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("original verified identity");
  await expect(page).toHaveURL(/\/auth\/callback\/google$/);
  expect(await prisma.providerMfaEnrollment.count({ where: { session: { userId: original.user.id } } })).toBe(0);
  expect((await prisma.user.findUniqueOrThrow({ where: { email } })).mfaEnabled).toBe(false);
  await page.getByRole("link", { name: "Return to security settings" }).click();
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
});

for (const provider of ["google", "github"] as const) {
  test(`security settings ${provider === "github" ? "recovers a same-owner legacy GitHub identity" : "links Google"} with independent password proof and replaces sessions`, async ({ page, context, request }) => {
    const password = "OAuth-link-fixture-only-54!";
    const registration = await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email, password } });
    expect(registration.status()).toBe(200);
    const original = (await registration.json()).result.data;
    if (provider === "github") await prisma.account.create({ data: { userId: original.user.id, provider, providerAccountId: subject } });
    await page.goto("/login?redirect=/settings?tab=security");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    const name = provider === "google" ? "Link Google" : "Verify GitHub identity";
    await page.getByRole("button", { name, exact: true }).click();
    await page.getByLabel("Current password for provider linking").fill("incorrect-password");
    await page.getByRole("button", { name: "Continue to provider", exact: true }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Confirm your current password");
    await page.getByLabel("Current password for provider linking").fill(password);
    const { response } = await providerSignIn(page, provider, { link: true, expireAccess: true });
    expect(response.status()).toBe(200);
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await expect(page.getByText("Verified identity linked", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `Link ${provider === "google" ? "Google" : "GitHub"}`, exact: true })).toBeDisabled();
    expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${original.token}` } })).status()).toBe(401);
    expect(await prisma.authSession.count({ where: { userId: original.user.id, revokedAt: null } })).toBe(1);
    expect(await prisma.account.count({ where: { userId: original.user.id, verifiedAt: { not: null } } })).toBe(1);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(stored).not.toContain(password);
    expect(stored).not.toContain("flowmind-oauth-purpose:");
    expect((await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2")).toMatchObject({ httpOnly: true });
    await page.getByRole("button", { name: "Log Out", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
    const signedIn = await providerSignIn(page, provider);
    expect(signedIn.response.status()).toBe(200);
    expect((await signedIn.response.json()).result.data.user.id).toBe(original.user.id);
    await expect(page).toHaveURL(/\/pipelines$/);
  });
}

for (const provider of ["google", "github"] as const) {
  test(`${provider} HTTP fixture signs in via the real callback, persists refresh, revokes logout and refuses replay`, async ({ page, context, request }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const { response, callbackUrl } = await providerSignIn(page, provider);
    expect(response.status()).toBe(200);
    const data = (await response.json()).result.data;
    expect(data.user.email).toBe(email);
    expect(data).not.toHaveProperty("refreshToken");
    await expect(page).toHaveURL(/\/pipelines$/);
    await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
    expect((await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2")).toMatchObject({ httpOnly: true });
    expect((await context.cookies()).some((cookie) => cookie.name.startsWith("flowmind_oauth_"))).toBe(false);
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("flowmind-oauth-return:")))).toEqual([]);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.passwordHash).toBeNull();
    expect(await prisma.account.count({ where: { userId: user.id, verifiedAt: { not: null } } })).toBe(1);
    await context.clearCookies({ name: "flowmind_token" });
    const refresh = page.waitForResponse((res) => res.url().endsWith("/trpc/auth.refresh"));
    await page.reload();
    expect((await refresh).status()).toBe(200);
    await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Log Out", exact: true }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { Authorization: `Bearer ${data.token}` } })).status()).toBe(401);
    const replay = page.waitForResponse((res) => res.url().endsWith("/trpc/auth.ssoCallback"));
    await page.goto(callbackUrl);
    expect((await replay).status()).toBe(401);
    await expect(page.getByRole("main").getByRole("alert")).toContainText("sign-in request");
    await expect(page).toHaveURL(new RegExp(`/auth/callback/${provider}$`));
    expect((await context.cookies()).some((cookie) => ["flowmind_refresh_v2", "flowmind_token"].includes(cookie.name))).toBe(false);
    expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(1);
    expect(errors).toEqual([]);
  });
}

test("verified OAuth still requires local MFA without exposing ordinary credentials or storing the challenge", async ({ page, context }) => {
  const user = await prisma.user.create({ data: { email, mfaEnabled: true, mfaSecret: secret,
    accounts: { create: { provider: "google", providerAccountId: subject, verifiedAt: new Date() } } } });
  const { response } = await providerSignIn(page, "google");
  expect(response.status()).toBe(200);
  const challenge = (await response.json()).result.data;
  expect(Object.keys(challenge).sort()).toEqual(["challengeToken", "expiresAt", "mfaRequired"]);
  await expect(page.getByRole("heading", { name: "Verify your sign in" })).toBeVisible();
  await expect(page).toHaveURL(/\/auth\/callback\/google$/);
  expect((await context.cookies()).some((cookie) => ["flowmind_token", "flowmind_refresh_v2"].includes(cookie.name))).toBe(false);
  expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(challenge.challengeToken);
  await page.getByLabel("Authenticator or recovery code").fill("invalid");
  await page.getByRole("button", { name: "Verify & Sign In" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid");
  expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  await page.getByLabel("Authenticator or recovery code").fill(totp(secret));
  await page.getByRole("button", { name: "Verify & Sign In" }).click();
  await expect(page).toHaveURL(/\/pipelines$/);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
  expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(1);
});

for (const failure of ["missingCookie", "denied", "wrongPkce"] as const) {
  test(`OAuth ${failure} fails visibly without creating an account and strips callback secrets`, async ({ page, context }) => {
    const { response } = await providerSignIn(page, "google", { [failure]: true });
    expect(response.status()).toBe(failure === "denied" ? 400 : 401);
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
    await expect(page.getByRole("main").getByRole("alert")).not.toContainText("private-provider-error");
    await expect(page).toHaveURL(/\/auth\/callback\/google$/);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    expect((await context.cookies()).some((cookie) => ["flowmind_token", "flowmind_refresh_v2"].includes(cookie.name))).toBe(false);
    const attempt = await prisma.oAuthAttempt.findUniqueOrThrow({ where: { stateHash: hash(states[0]!) } });
    expect(Boolean(attempt.usedAt)).toBe(failure !== "missingCookie");
    await page.getByRole("link", { name: "Return to sign in" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
}

test("external return destinations are discarded and malformed callbacks fail locally", async ({ page }) => {
  await page.goto("/auth/callback/google?state=invalid&code=private-code");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Missing sign-in request");
  await expect(page).toHaveURL(/\/auth\/callback\/google$/);
  const { response } = await providerSignIn(page, "google", { redirect: "https://attacker.invalid/" });
  expect(response.status()).toBe(200);
  await expect(page).toHaveURL(/\/home$/);
});
