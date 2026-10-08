import { test, expect, type Page } from "./fixtures";
import { randomUUID } from "node:crypto";
import { prisma } from "../packages/db/src";
import { totp } from "../apps/api/src/__integration__/totp";

const password = "Browser-passkey-fixture-54!";
let email: string;
const loginChallenges = new Set<string>();
let networkEvents: string[];

test.beforeEach(async ({ page, request }) => {
  networkEvents = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.isNavigationRequest() || path.startsWith("/trpc/auth.")) networkEvents.push(`request ${request.method()} ${path}`);
  });
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (response.request().isNavigationRequest() || path.startsWith("/trpc/auth.")) networkEvents.push(`response ${response.status()} ${path}`);
  });
  page.on("requestfailed", (request) => networkEvents.push(`failed ${new URL(request.url()).pathname}`));
  email = `passkey-${randomUUID()}@integration.flowmind.test`;
  const response = await request.post(`${process.env.API_URL}/trpc/auth.register`, {
    data: { email, password, name: "Passkey Fixture" },
  });
  expect(response.status()).toBe(200);
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    console.error(networkEvents.join("\n"));
    await testInfo.attach("sanitized-network", { body: networkEvents.join("\n"), contentType: "text/plain" });
  }
  await prisma.webAuthnChallenge.deleteMany({ where: { challenge: { in: [...loginChallenges] } } });
  loginChallenges.clear();
  await prisma.user.deleteMany({ where: { email } });
});

test.afterAll(async () => { await prisma.$disconnect(); });

async function signIn(page: Page) {
  await page.goto("/login?redirect=/pipelines");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(/\/pipelines$/);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible({ timeout: 30_000 });
}

async function addVirtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  });
}

async function enrollPasskey(page: Page) {
  await page.goto("/settings");
  await page.getByRole("button", { name: "Security", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Passkeys", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add a passkey", exact: true }).click();
  await page.getByLabel("Current password", { exact: true }).fill(password);
  const verification = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.verifyWebauthn"));
  await page.getByRole("button", { name: "Continue with device", exact: true }).click();
  expect((await verification).status()).toBe(200);
  await expect(page.getByText("Device passkey", { exact: true })).toBeVisible();
}

async function startPasskeyLogin(page: Page) {
  await expect(page.getByRole("button", { name: "Google", exact: true })).toBeVisible();
  const options = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.webauthnAuthOptions"));
  const verification = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.verifyWebauthnLogin"));
  await page.getByRole("button", { name: "Sign in with a passkey", exact: true }).click();
  const response = await options;
  expect(response.status()).toBe(200);
  loginChallenges.add((await response.json()).result.data.challenge);
  return verification;
}

async function logout(page: Page) {
  const start = networkEvents.length;
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("button", { name: "Google", exact: true })).toBeVisible();
  const events = networkEvents.slice(start);
  expect(events.filter((event) => event === "request GET /login")).toHaveLength(1);
  const completed = events.indexOf("response 200 /trpc/auth.logout");
  expect(completed).toBeGreaterThanOrEqual(0);
  expect(events.slice(completed + 1).filter((event) => /^request GET \/trpc\/auth\.(linkedProviders|samlOrganizations)$/.test(event))).toEqual([]);
}

test("registers, signs in with, and removes a browser-bound passkey", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await addVirtualAuthenticator(page);
  await signIn(page);
  await enrollPasskey(page);
  expect(await prisma.webAuthnCredential.count({ where: { user: { email } } })).toBe(1);

  await logout(page);
  await page.goto("/login?redirect=/settings");
  expect((await startPasskeyLogin(page)).status()).toBe(200);
  await expect(page).toHaveURL(/\/settings$/);

  await page.getByRole("button", { name: "Security", exact: true }).click();
  await page.getByRole("button", { name: "Remove passkey", exact: true }).click();
  await page.getByLabel("Current password", { exact: true }).fill(password);
  const removal = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.removePasskey"));
  await page.getByRole("button", { name: "Confirm removal", exact: true }).click();
  expect((await removal).status()).toBe(200);
  await expect(page.getByText("No passkeys registered.", { exact: true })).toBeVisible();
  expect(await prisma.webAuthnCredential.count({ where: { user: { email } } })).toBe(0);
  expect((await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2")).toBeTruthy();
  expect(errors).toEqual([]);
});

test("refuses a missing browser binding and requires local MFA before issuing any passkey login session", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await addVirtualAuthenticator(page);
  await signIn(page);
  await enrollPasskey(page);
  await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
  await page.getByLabel("Current password for security changes").fill(password);
  await page.getByRole("button", { name: "Continue setup", exact: true }).click();
  const key = page.getByLabel("Authenticator setup key");
  await expect(key).toBeVisible();
  await page.getByLabel("Verification code", { exact: true }).fill(totp((await key.innerText()).trim(), Date.now() - 30_000));
  await page.getByRole("button", { name: "Verify & Enable", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  const codes = await page.getByRole("list", { name: "Recovery codes" }).locator("li").allTextContents();
  await page.getByRole("button", { name: "I saved my recovery codes" }).click();
  await logout(page);
  await page.route("**/trpc/auth.verifyWebauthnLogin", async (route) => {
    await context.clearCookies({ name: /^flowmind_passkey_/ });
    await route.continue();
  }, { times: 1 });
  expect((await startPasskeyLogin(page)).status()).toBe(403);
  await expect(page.getByRole("alert").filter({ hasText: "browser binding" })).toBeVisible();
  expect((await context.cookies()).some((cookie) => cookie.name === "flowmind_refresh_v2")).toBe(false);
  const before = await prisma.authSession.count({ where: { user: { email } } });
  const verified = await startPasskeyLogin(page);
  expect(verified.status()).toBe(200);
  expect((await verified.json()).result.data).toMatchObject({ mfaRequired: true });
  expect((await verified.json()).result.data).not.toHaveProperty("token");
  expect(await prisma.authSession.count({ where: { user: { email } } })).toBe(before);
  expect((await context.cookies()).some((cookie) => ["flowmind_refresh_v2", "flowmind_token"].includes(cookie.name))).toBe(false);
  await expect(page.getByRole("heading", { name: "Verify your sign in" })).toBeVisible();
  await page.getByLabel("Authenticator or recovery code").fill(codes[0]!);
  const completion = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.completeMfa"));
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  expect((await completion).status()).toBe(200);
  await expect(page).toHaveURL(/\/home$/);
  expect(await prisma.mfaRecoveryCode.count({ where: { user: { email }, usedAt: { not: null } } })).toBe(1);
  expect(errors).toEqual([]);
});
