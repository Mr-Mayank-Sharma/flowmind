import { test, expect, type Page } from "./fixtures";
import { randomUUID } from "node:crypto";
import { prisma } from "../packages/db/src";
import { totp } from "../apps/api/src/__integration__/totp";

const password = "Browser-fixture-only-54!";
let email: string;

test.beforeEach(async ({ request }) => {
  email = `browser-${randomUUID()}@integration.flowmind.test`;
  const response = await request.post(`${process.env.API_URL}/trpc/auth.register`, {
    data: { email: ` ${email.toUpperCase()} `, password, name: "Browser Fixture" },
  });
  expect(response.status()).toBe(200);
  expect((await response.json()).result.data.user.email).toBe(email);
});

test.afterEach(async () => {
  await prisma.user.deleteMany({ where: { email } });
});

test.afterAll(async () => { await prisma.$disconnect(); });

async function signIn(page: Page) {
  await page.goto("/login?redirect=/pipelines");
  await page.getByLabel("Email", { exact: true }).fill(email.toUpperCase());
  await page.getByLabel("Password", { exact: true }).fill(password);
  const response = page.waitForResponse((res) => res.url().endsWith("/trpc/auth.login"));
  await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
  const login = await response;
  expect(login.status()).toBe(200);
  expect((await login.json()).result.data).not.toHaveProperty("refreshToken");
  await expect(page).toHaveURL(/\/pipelines$/);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
}

test("browser login stores an HttpOnly refresh cookie, reload refreshes, logout revokes", async ({ page, context, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  const refresh = (await context.cookies()).find((cookie) => cookie.name === "flowmind_refresh_v2");
  expect(refresh).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/trpc", domain: new URL(process.env.APP_URL!).hostname });
  expect(await page.evaluate(() => document.cookie)).not.toContain("flowmind_refresh");
  const tokenBefore = (await context.cookies()).find((cookie) => cookie.name === "flowmind_token")?.value;
  await context.clearCookies({ name: "flowmind_token" });
  const rotation = page.waitForResponse((res) => res.url().endsWith("/trpc/auth.refresh"));
  await page.reload();
  expect((await rotation).status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
  const tokenAfter = (await context.cookies()).find((cookie) => cookie.name === "flowmind_token")?.value;
  expect(tokenAfter).toBeTruthy();
  expect(tokenAfter).not.toBe(tokenBefore);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  expect(await prisma.authRefreshToken.count({ where: { session: { userId: user.id }, usedAt: { not: null } } })).toBe(1);
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await context.cookies()).some((cookie) => cookie.name === "flowmind_refresh_v2")).toBe(false);
  const denied = await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { Authorization: `Bearer ${tokenAfter}` } });
  expect(denied.status()).toBe(401);
  expect(errors).toEqual([]);
});

test("two tabs refresh concurrently without replay-revoking their shared session", async ({ page, context }) => {
  await signIn(page);
  const second = await context.newPage();
  await second.goto("/pipelines");
  await expect(second.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
  await context.clearCookies({ name: "flowmind_token" });
  await Promise.all([page.reload(), second.reload()]);
  for (const tab of [page, second]) {
    await expect(tab.getByRole("heading", { name: "Pipelines", exact: true })).toBeVisible();
    await expect(tab.getByText(email, { exact: true }).first()).toBeVisible();
    await expect(tab).toHaveURL(/\/pipelines$/);
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  expect(await prisma.authSession.count({ where: { userId: user.id, revokedAt: { not: null } } })).toBe(0);
  expect(await prisma.authRefreshToken.count({ where: { session: { userId: user.id }, usedAt: { not: null } } })).toBe(1);
  await second.close();
});

test("enrolls an authenticator, requires the second factor, consumes recovery once, and securely disables", async ({ page, context, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  const oldToken = (await context.cookies()).find((cookie) => cookie.name === "flowmind_token")!.value;
  await page.goto("/settings");
  await page.getByRole("button", { name: "Security", exact: true }).click();
  await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
  await page.getByLabel("Current password for security changes").fill(password);
  await page.getByRole("button", { name: "Continue setup", exact: true }).click();
  const key = page.getByLabel("Authenticator setup key");
  await expect(key).toBeVisible();
  const secret = (await key.innerText()).trim();
  await page.getByLabel("Verification code", { exact: true }).fill(totp(secret, Date.now() - 30_000));
  await context.clearCookies({ name: "flowmind_token" });
  const securityRefresh = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.refresh"));
  const enrollment = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.confirmMfa"));
  const successfulEnrollment = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.confirmMfa") && response.status() === 200);
  await page.getByRole("button", { name: "Verify & Enable", exact: true }).click();
  expect((await enrollment).status()).toBe(401);
  expect((await securityRefresh).status()).toBe(200);
  const confirmed = await successfulEnrollment;
  expect(confirmed.status()).toBe(200);
  expect((await confirmed.json()).result.data).not.toHaveProperty("refreshToken");
  await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  const codes = await page.getByRole("list", { name: "Recovery codes" }).locator("li").allTextContents();
  expect(codes).toHaveLength(10);
  expect((await request.get(`${process.env.API_URL}/trpc/auth.me`, { headers: { Authorization: `Bearer ${oldToken}` } })).status()).toBe(401);
  const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
  expect(stored.mfaEnabled).toBe(true);
  expect(stored.mfaSecret).not.toContain(secret);
  await page.getByRole("button", { name: "I saved my recovery codes" }).click();
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);

  const startChallenge = async () => {
    await page.goto("/login?redirect=/pipelines");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    const started = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.login"));
    await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
    const response = await started;
    expect(response.status()).toBe(200);
    expect((await response.json()).result.data).toMatchObject({ mfaRequired: true });
    await expect(page.getByRole("heading", { name: "Verify your sign in" })).toBeVisible();
    expect((await context.cookies()).some((cookie) => cookie.name === "flowmind_token")).toBe(false);
  };
  await startChallenge();
  await page.getByLabel("Authenticator or recovery code").fill("invalid");
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid" })).toBeVisible();
  await page.getByLabel("Authenticator or recovery code").fill(totp(secret));
  const totpResponse = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.completeMfa"));
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  expect((await totpResponse).status()).toBe(200);
  await expect(page).toHaveURL(/\/pipelines$/);
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);

  await startChallenge();
  await page.getByLabel("Authenticator or recovery code").fill(codes[0]!);
  const recoveryResponse = page.waitForResponse((response) => response.url().endsWith("/trpc/auth.completeMfa"));
  await page.getByRole("button", { name: "Verify & Sign In", exact: true }).click();
  expect((await recoveryResponse).status()).toBe(200);
  await expect(page).toHaveURL(/\/pipelines$/);
  expect(await prisma.mfaRecoveryCode.count({ where: { userId: stored.id, usedAt: { not: null } } })).toBe(1);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Security", exact: true }).click();
  await page.getByRole("button", { name: "Disable authenticator", exact: true }).click();
  await page.getByLabel("Current password for security changes").fill(password);
  await page.getByLabel("Authenticator or recovery code").fill(codes[0]!);
  await page.getByRole("button", { name: "Confirm disable", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid" })).toBeVisible();
  await page.getByLabel("Authenticator or recovery code").fill(codes[1]!);
  await page.getByRole("button", { name: "Confirm disable", exact: true }).click();
  await expect(page.getByText("Authenticator not enabled", { exact: true })).toBeVisible();
  expect((await prisma.user.findUniqueOrThrow({ where: { id: stored.id } })).mfaEnabled).toBe(false);
  expect(await prisma.mfaRecoveryCode.count({ where: { userId: stored.id } })).toBe(0);
  await page.getByRole("button", { name: "Log Out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await signIn(page);
  expect(errors).toEqual([]);
});
