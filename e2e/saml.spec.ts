import { test, expect, type Page } from "./fixtures";
import type { APIRequestContext, BrowserContext } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { Prisma, prisma } from "../packages/db/src";
import { samlTestConfig, samlTestResponse } from "../packages/auth/src/__tests__/fixtures/saml";
import { totp } from "../apps/api/src/__integration__/totp";

const password = "SAML-browser-fixture-only-54!";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
let fixtureId: string;
let orgId: string;
let organizationName: string;
let email: string;
let subject: string;
let networkEvents: string[];

test.beforeEach(async ({ page }) => {
  fixtureId = randomUUID();
  orgId = `saml-browser-${fixtureId}`;
  organizationName = `SAML browser ${fixtureId.slice(0, 8)}`;
  email = `saml-browser-${fixtureId}@integration.flowmind.test`;
  subject = `subject-${fixtureId}`;
  networkEvents = [];
  await prisma.org.create({ data: { id: orgId, slug: orgId, name: organizationName, samlConfig: samlTestConfig } });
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
  if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach("sanitized-network", { body: networkEvents.join("\n"), contentType: "text/plain" });
  await prisma.orgMember.deleteMany({ where: { orgId } });
  await prisma.user.deleteMany({ where: { email: { in: [email, `saml-member-${fixtureId}@integration.flowmind.test`] } } });
  await prisma.org.delete({ where: { id: orgId } });
});

test.afterAll(async () => { await prisma.$disconnect(); });

type IdpOptions = {
  missingCookie?: boolean;
  expireAccess?: boolean;
  email?: string;
  invalidRecipient?: boolean;
};

async function prepareIdp(page: Page, options: IdpOptions = {}) {
  let state = "";
  let callbackUrl = "";
  let assertion = "";
  await page.route(`${samlTestConfig.idpSsoUrl}?**`, async (route) => {
    const authorize = new URL(route.request().url());
    state = authorize.searchParams.get("RelayState")!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await prisma.samlAttempt.findUniqueOrThrow({ where: { stateHash: hash(state) } });
    const requestXml = inflateRawSync(Buffer.from(authorize.searchParams.get("SAMLRequest")!, "base64")).toString();
    expect(requestXml).toContain(`ID="${stored.requestId}"`);
    expect(requestXml).toContain(`AssertionConsumerServiceURL="${process.env.API_URL}/auth/saml/acs"`);
    const cookie = (await page.context().cookies()).find((entry) => entry.name === `flowmind_saml_${state}`);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/trpc/auth.samlCallback" });
    expect(hash(cookie!.value)).toBe(stored.bindingHash);
    if (options.missingCookie) await page.context().clearCookies({ name: cookie!.name });
    if (options.expireAccess) await page.context().clearCookies({ name: "flowmind_token" });
    assertion = samlTestResponse({ binding: { orgId: stored.orgId, requestId: stored.requestId, acsUrl: stored.acsUrl, createdAt: stored.createdAt },
      email: options.email ?? email, subject,
      transformAssertion: options.invalidRecipient ? (xml) => xml.replace(/Recipient="[^"]+"/, 'Recipient="https://attacker.invalid/acs"') : undefined });
    await route.fulfill({ status: 200, contentType: "text/html", body: `<form method="POST" action="${stored.acsUrl}"><input type="hidden" name="SAMLResponse" value="${assertion}"><input type="hidden" name="RelayState" value="${state}"><button type="submit">Submit signed organization response</button></form>` });
  }, { times: 1 });
  return async () => {
    await expect(page).toHaveURL(new RegExp(`^${samlTestConfig.idpSsoUrl.replaceAll(".", "\\.")}\\?`));
    const staged = page.waitForResponse((response) => response.url() === `${process.env.API_URL}/auth/saml/acs`);
    const completed = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.samlCallback") && response.status() !== 401);
    await page.getByRole("button", { name: "Submit signed organization response", exact: true }).click();
    const acs = await staged;
    expect(acs.status()).toBe(303);
    expect(acs.request().headers()["cookie"] ?? "").not.toContain("flowmind_saml_");
    expect(acs.headers()["cache-control"]).toBe("no-store");
    expect(acs.headers()["referrer-policy"]).toBe("no-referrer");
    expect(acs.headers()["set-cookie"]).toBeUndefined();
    callbackUrl = acs.headers()["location"]!;
    expect(new URL(callbackUrl).pathname).toBe("/auth/saml/callback");
    expect(new URL(callbackUrl).search).toBe("");
    expect(callbackUrl).not.toContain(assertion);
    const response = await completed;
    return { response, callbackUrl, assertion, state };
  };
}

async function organizationSignIn(page: Page, options: IdpOptions & { redirect?: string } = {}) {
  const finish = await prepareIdp(page, options);
  await page.goto(`/login?redirect=${encodeURIComponent(options.redirect ?? "/pipelines")}`);
  await page.getByLabel("Organization ID", { exact: true }).fill(orgId);
  await page.getByRole("button", { name: "Continue with organization", exact: true }).click();
  return finish();
}

async function registerOwner(request: APIRequestContext) {
  const registration = await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email, password } });
  expect(registration.status()).toBe(200);
  const auth = (await registration.json()).result.data as { user: { id: string }; token: string };
  await prisma.orgMember.create({ data: { orgId, userId: auth.user.id, role: "OWNER" } });
  return auth;
}

async function passwordSignIn(page: Page, factor?: string) {
  await page.goto("/login?redirect=/settings?tab=security");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
  if (factor) {
    await expect(page.getByRole("heading", { name: "Verify your sign in", exact: true })).toBeVisible();
    await page.getByLabel("Authenticator or recovery code", { exact: true }).fill(factor);
    await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  }
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
}

async function linkOwner(page: Page, options: IdpOptions = {}, factor?: string) {
  await page.getByRole("button", { name: `Link ${organizationName} identity`, exact: true }).click();
  await page.getByLabel("Current password for organization linking").fill(password);
  if (factor) await page.getByLabel("Authenticator or recovery code for organization linking").fill(factor);
  const finish = await prepareIdp(page, options);
  await page.getByRole("button", { name: "Continue to organization", exact: true }).click();
  const result = await finish();
  expect(result.response.status()).toBe(200);
  await expect(page).toHaveURL(/\/settings\?tab=security$/);
  await expect(page.getByText("Organization identity linked", { exact: true })).toBeVisible();
  return result;
}

async function logout(page: Page) {
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
}

async function assertPrivateCallback(page: Page, context: BrowserContext, state: string) {
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(storage).not.toContain("flowmind-saml-");
  expect(storage).not.toContain("handoffToken");
  expect(storage).not.toContain("SAMLResponse");
  expect((await context.cookies()).some((entry) => entry.name === `flowmind_saml_${state}`)).toBe(false);
}

test("signed cross-site POST authenticates only at the cookie-bound callback, refreshes, logs out and rejects replay", async ({ page, context, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const result = await organizationSignIn(page);
  expect(result.response.status()).toBe(200);
  const auth = (await result.response.json()).result.data;
  expect(auth.user.email).toBe(email);
  expect(auth).not.toHaveProperty("refreshToken");
  await expect(page).toHaveURL(/\/pipelines$/);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
  expect((await context.cookies()).find((entry) => entry.name === "flowmind_refresh_v2")).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  const stored = await prisma.samlAttempt.findUniqueOrThrow({ where: { stateHash: hash(result.state) } });
  expect(stored.usedAt).not.toBeNull();
  expect(stored.responseCiphertext).toBeNull();
  expect(await prisma.samlIdentity.count({ where: { orgId, userId: auth.user.id, nameId: subject } })).toBe(1);
  await assertPrivateCallback(page, context, result.state);
  await context.clearCookies({ name: "flowmind_token" });
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.refresh"));
  await page.reload();
  expect((await refreshed).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
  await logout(page);
  expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${auth.token}` } })).status()).toBe(401);
  await page.goto(result.callbackUrl);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid or expired");
  await expect(page).toHaveURL(`${process.env.APP_URL}/auth/saml/callback`);
  expect((await context.cookies()).some((entry) => entry.name === "flowmind_token")).toBe(false);
  const callback = await request.get(`${process.env.APP_URL}/auth/saml/callback`);
  expect(callback.headers()["referrer-policy"]).toBe("no-referrer");
  expect(callback.headers()["cache-control"]).toContain("no-store");
  expect(callback.headers()["x-robots-tag"]).toBe("noindex, nofollow");
  expect(errors).toEqual([]);
});

for (const rejection of ["missing cookie", "expired handoff", "signed wrong recipient"] as const) {
  test(`organization callback refuses ${rejection} and strips the handoff from the URL`, async ({ page, context }) => {
    if (rejection === "expired handoff") await page.route(`${process.env.API_URL}/trpc/auth.samlCallback`, async (route) => {
      const input = route.request().postDataJSON() as { state: string };
      await prisma.samlAttempt.update({ where: { stateHash: hash(input.state) }, data: { handoffExpiresAt: new Date(Date.now() - 1000) } });
      await route.continue();
    }, { times: 1 });
    const result = await organizationSignIn(page, { missingCookie: rejection === "missing cookie", invalidRecipient: rejection === "signed wrong recipient" });
    expect(result.response.status()).toBe(403);
    await expect(page).toHaveURL(`${process.env.APP_URL}/auth/saml/callback`);
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid or expired");
    await expect(page.getByRole("link", { name: "Return to sign in", exact: true })).toBeVisible();
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    expect(await prisma.samlIdentity.count({ where: { orgId } })).toBe(0);
    const stored = await prisma.samlAttempt.findUniqueOrThrow({ where: { stateHash: hash(result.state) } });
    expect(stored.usedAt !== null).toBe(rejection === "signed wrong recipient");
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("flowmind-saml-")))).toEqual([]);
    expect((await context.cookies()).some((entry) => entry.name === "flowmind_token")).toBe(false);
  });
}

test("malformed organization callbacks strip query and fragment secrets without starting completion", async ({ page, context }) => {
  let completions = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/trpc/auth.samlCallback") completions += 1;
  });
  const state = "a".repeat(43);
  const handoffToken = `${randomUUID()}.${"b".repeat(43)}`;
  for (const suffix of [
    `?state=${state}&handoffToken=${handoffToken}`,
    `#state=${state}&state=${state}&handoffToken=${handoffToken}`,
    `#state=${state}&handoffToken=${handoffToken}&SAMLResponse=unsigned`,
  ]) {
    await page.goto(`/auth/saml/callback${suffix}`);
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid or expired");
    await expect(page).toHaveURL(`${process.env.APP_URL}/auth/saml/callback`);
    expect((await context.cookies()).some((entry) => ["flowmind_token", "flowmind_refresh_v2"].includes(entry.name))).toBe(false);
  }
  expect(completions).toBe(0);
});

test("existing local email is not auto-linked or merged by an organization assertion", async ({ page, context, request }) => {
  const owner = await registerOwner(request);
  const result = await organizationSignIn(page);
  expect(result.response.status()).toBe(409);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("independent account linking");
  await expect(page).toHaveURL(`${process.env.APP_URL}/auth/saml/callback`);
  expect(await prisma.user.count({ where: { email } })).toBe(1);
  expect(await prisma.samlIdentity.count({ where: { orgId } })).toBe(0);
  expect(await prisma.authSession.count({ where: { userId: owner.user.id } })).toBe(1);
  expect((await context.cookies()).some((entry) => entry.name === "flowmind_token")).toBe(false);
});

test("owner configures SAML through settings, independently links with expired access and signs in with the same stable subject", async ({ page, context, request }) => {
  const owner = await registerOwner(request);
  await prisma.org.update({ where: { id: orgId }, data: { samlConfig: Prisma.JsonNull } });
  await passwordSignIn(page);
  await page.getByRole("button", { name: `Configure ${organizationName} SSO`, exact: true }).click();
  await page.getByLabel("Identity provider entity ID", { exact: true }).fill(samlTestConfig.idpEntityId);
  await page.getByLabel("Identity provider sign-in URL", { exact: true }).fill(samlTestConfig.idpSsoUrl);
  await page.getByLabel("Identity provider signing certificate", { exact: true }).fill("not-a-certificate");
  await page.getByRole("button", { name: "Save organization SSO", exact: true }).click();
  await expect(page.getByRole("region", { name: `Configure ${organizationName} SAML` }).getByRole("alert")).toContainText("configuration is invalid");
  expect((await prisma.org.findUniqueOrThrow({ where: { id: orgId } })).samlConfig).toBeNull();
  await page.getByLabel("Identity provider signing certificate", { exact: true }).fill(samlTestConfig.idpCertificate);
  await page.getByRole("button", { name: "Save organization SSO", exact: true }).click();
  await expect(page.getByText("Organization SSO configuration saved", { exact: true })).toBeVisible();
  expect((await prisma.org.findUniqueOrThrow({ where: { id: orgId } })).samlConfig).toMatchObject({ idpEntityId: samlTestConfig.idpEntityId });
  await page.getByRole("button", { name: `Link ${organizationName} identity`, exact: true }).click();
  await page.getByLabel("Current password for organization linking").fill("incorrect-password");
  await page.getByRole("button", { name: "Continue to organization", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Confirm your current password");
  expect(await prisma.samlAttempt.count({ where: { orgId } })).toBe(0);
  await page.getByRole("button", { name: "Cancel organization linking", exact: true }).click();
  const linked = await linkOwner(page, { expireAccess: true });
  expect(await prisma.authRefreshToken.count({ where: { session: { userId: owner.user.id }, usedAt: { not: null } } })).toBeGreaterThanOrEqual(1);
  expect(await prisma.authSession.count({ where: { userId: owner.user.id, revokedAt: null } })).toBe(1);
  expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { authorization: `Bearer ${owner.token}` } })).status()).toBe(401);
  await assertPrivateCallback(page, context, linked.state);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(password);
  await logout(page);
  const returned = await organizationSignIn(page, { email: `changed-${fixtureId}@integration.flowmind.test` });
  expect(returned.response.status()).toBe(200);
  expect((await returned.response.json()).result.data.user.id).toBe(owner.user.id);
  await expect(page).toHaveURL(/\/pipelines$/);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.user.id } })).email).toBe(email);
});

test("organization sign in preserves FlowMind MFA and one-use recovery after independent linking", async ({ page, context, request }) => {
  const owner = await registerOwner(request);
  const setupResponse = await request.post(`${process.env.API_URL}/trpc/auth.setupMfa`, { headers: { authorization: `Bearer ${owner.token}` }, data: { currentPassword: password } });
  expect(setupResponse.status()).toBe(200);
  const setup = (await setupResponse.json()).result.data as { secret: string };
  const confirmation = await request.post(`${process.env.API_URL}/trpc/auth.confirmMfa`, { headers: { authorization: `Bearer ${owner.token}` }, data: { currentPassword: password, token: totp(setup.secret, Date.now() - 30_000) } });
  expect(confirmation.status()).toBe(200);
  const codes = (await confirmation.json()).result.data.recoveryCodes as string[];
  await passwordSignIn(page, codes[0]);
  await linkOwner(page, {}, codes[1]);
  await logout(page);
  const result = await organizationSignIn(page);
  expect(result.response.status()).toBe(200);
  const challenge = (await result.response.json()).result.data;
  expect(challenge).toMatchObject({ mfaRequired: true });
  expect(challenge).not.toHaveProperty("token");
  await expect(page).toHaveURL(`${process.env.APP_URL}/auth/saml/callback`);
  await expect(page.getByRole("heading", { name: "Verify your organization sign in", exact: true })).toBeVisible();
  expect((await context.cookies()).some((entry) => entry.name === "flowmind_refresh_v2" || entry.name === "flowmind_token")).toBe(false);
  expect(await prisma.authSession.count({ where: { userId: owner.user.id, revokedAt: null } })).toBe(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(challenge.challengeToken);
  await page.getByLabel("Authenticator or recovery code", { exact: true }).fill(codes[1]!);
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Invalid");
  await page.getByLabel("Authenticator or recovery code", { exact: true }).fill(codes[2]!);
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  await expect(page).toHaveURL(/\/pipelines$/);
  expect(await prisma.mfaRecoveryCode.count({ where: { userId: owner.user.id, usedAt: { not: null } } })).toBe(3);
  await assertPrivateCallback(page, context, result.state);
});

test("ordinary members see linking status but never owner configuration controls or certificates", async ({ page, request }) => {
  const registration = await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email, password } });
  expect(registration.status()).toBe(200);
  const userId = (await registration.json()).result.data.user.id as string;
  await prisma.orgMember.create({ data: { orgId, userId, role: "MEMBER" } });
  await passwordSignIn(page);
  await expect(page.getByRole("button", { name: `Link ${organizationName} identity`, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: `Configure ${organizationName} SSO`, exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Identity provider signing certificate", { exact: true })).toHaveCount(0);
  expect(await page.locator("body").innerText()).not.toContain("BEGIN CERTIFICATE");
});
