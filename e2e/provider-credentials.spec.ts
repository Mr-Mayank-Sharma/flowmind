import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "./fixtures";
import { prisma } from "../packages/db/src";
import type { ModelProvider } from "../apps/web/src/lib/api/models";

const password = "Browser-provider-fixture-54!";
const key = "browser-fixture-personal-secret";
let email: string;
const emails: string[] = [];

test.beforeEach(async ({ request }) => {
  email = `provider-browser-${randomUUID()}@integration.flowmind.test`;
  emails.push(email);
  const response = await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email, password, name: "Provider Browser" } });
  expect(response.status()).toBe(200);
});

test.afterEach(async () => {
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
  await prisma.session.deleteMany({ where: { userId: { in: users.map(user => user.id) } } });
  await prisma.user.deleteMany({ where: { email: { in: emails.splice(0) } } });
});

test.afterAll(async () => { await prisma.$disconnect(); });

async function signIn(page: Page, account = email, destination = "/models") {
  await page.goto(`/login?redirect=${destination}`);
  await page.getByLabel("Email", { exact: true }).fill(account);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const response = page.waitForResponse(res => res.url().endsWith("/trpc/auth.login"));
  await page.locator("form").getByRole("button", { name: "Sign In", exact: true }).click();
  const login = await response;
  expect(login.status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`${destination}$`));
  if (destination === "/models") await expect(page.getByTestId("provider-openai")).toContainText("Personal key required");
  const result: { result: { data: { token: string; user: { id: string; email: string } } } } = await login.json();
  return result;
}

async function assertNoStoredSecrets(page: Page, secrets = [key]) {
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, cookie: document.cookie }));
  for (const secret of secrets) expect(storage).not.toContain(secret);
}

async function saveKey(page: Page, value: string, replace = false) {
  const card = page.getByTestId("provider-openai");
  await card.getByRole("button", { name: replace ? "Replace personal key" : "Add personal key", exact: true }).click();
  const input = card.getByLabel("OpenAI personal API key", { exact: true });
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("type", "password");
  await input.fill(value);
  const response = page.waitForResponse(res => res.url().endsWith("/trpc/toolsV2.setProviderKey"));
  await card.getByRole("button", { name: "Save personal key", exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(card.getByRole("button", { name: "Replace personal key", exact: true })).toBeEnabled();
  await expect(card).toContainText("Personal key saved");
  await expect(card).toContainText("not verified with provider");
  await expect(card.locator("input")).toHaveCount(0);
  await assertNoStoredSecrets(page, [value]);
}

test("saves encrypted personal keys, rotates, reloads and removes without affecting another account", async ({ page, context, request }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await signIn(page);
  await saveKey(page, key);
  const owner = await prisma.user.findUniqueOrThrow({ where: { email } });
  const credential = await prisma.providerCredential.findUniqueOrThrow({ where: { userId_provider: { userId: owner.id, provider: "openai" } } });
  expect(credential.encryptedValue).not.toContain(key);
  const other = `provider-browser-${randomUUID()}@integration.flowmind.test`;
  emails.push(other);
  expect((await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email: other, password, name: "Other Provider Browser" } })).status()).toBe(200);
  const isolated = await context.browser()!.newContext();
  try {
    const second = await isolated.newPage();
    await signIn(second, other);
    await expect(second.getByTestId("provider-openai")).toContainText("Personal key required");
    const rotated = `${key}-rotated`;
    await saveKey(page, rotated, true);
    expect((await prisma.providerCredential.findUniqueOrThrow({ where: { id: credential.id } })).encryptedValue).not.toBe(credential.encryptedValue);
    await page.reload();
    await expect(page.getByTestId("provider-openai")).toContainText("Personal key saved");
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    const card = page.getByTestId("provider-openai");
    await card.getByRole("button", { name: "Remove OpenAI personal key", exact: true }).click();
    await expect(card).toContainText("Operator fallback is disabled");
    await card.getByRole("button", { name: "Confirm removal", exact: true }).click();
    await expect(card).toContainText("Personal key required");
    expect(await prisma.providerCredential.findUnique({ where: { id: credential.id } })).toBeNull();
    await page.reload();
    await expect(page.getByTestId("provider-openai")).toContainText("Personal key required");
    await assertNoStoredSecrets(page, [key, rotated]);
    await expect(second.getByTestId("provider-openai")).toContainText("Personal key required");
    expect(errors).toEqual([]);
  } finally { await isolated.close(); }
});

test("clears controlled drafts and visibility on cancel, provider changes, Escape and navigation", async ({ page }) => {
  await signIn(page);
  const openai = page.getByTestId("provider-openai");
  await openai.getByRole("button", { name: "Add personal key", exact: true }).click();
  await openai.getByLabel("OpenAI personal API key").fill(key);
  await openai.getByRole("button", { name: "Show OpenAI key", exact: true }).click();
  await expect(openai.getByLabel("OpenAI personal API key")).toHaveAttribute("type", "text");
  await openai.getByRole("button", { name: "Cancel", exact: true }).click();
  await openai.getByRole("button", { name: "Add personal key", exact: true }).click();
  await expect(openai.getByLabel("OpenAI personal API key")).toHaveValue("");
  await expect(openai.getByLabel("OpenAI personal API key")).toHaveAttribute("type", "password");
  await openai.getByLabel("OpenAI personal API key").fill(key);
  await page.getByTestId("provider-anthropic").getByRole("button", { name: "Add personal key", exact: true }).click();
  await expect(openai.locator("input")).toHaveCount(0);
  await page.getByLabel("Anthropic personal API key").press("Escape");
  await expect(page.locator('input[id^="provider-key-"]')).toHaveCount(0);
  await openai.getByRole("button", { name: "Add personal key", exact: true }).click();
  await openai.getByLabel("OpenAI personal API key").fill(key);
  await page.goto("/pipelines");
  await page.goto("/models");
  await expect(page.getByTestId("provider-openai")).toContainText("Personal key required");
  await expect(page.locator('input[id^="provider-key-"]')).toHaveCount(0);
  await assertNoStoredSecrets(page);
});

test("shows unreadable and setup-only credentials honestly, never as verified readiness", async ({ page }) => {
  const owner = await prisma.user.findUniqueOrThrow({ where: { email } });
  await prisma.providerCredential.create({ data: { userId: owner.id, provider: "openai", encryptedValue: "corrupted-fixture" } });
  await signIn(page, email, "/pipelines");
  await page.goto("/models");
  await expect(page.getByTestId("provider-openai")).toContainText("Personal key unreadable");
  const azure = page.getByTestId("provider-azure-openai");
  await expect(azure).toContainText("Additional setup required");
  await azure.getByRole("button", { name: "Add personal key", exact: true }).click();
  await azure.getByLabel("Azure OpenAI personal API key").fill(key);
  await azure.getByRole("button", { name: "Save personal key", exact: true }).click();
  await expect(azure.getByRole("button", { name: "Replace personal key", exact: true })).toBeEnabled();
  await expect(azure).toContainText("Additional setup required");
  await expect(azure).toContainText("not verified with provider");
  await expect(page.getByTestId("provider-github-copilot")).toContainText("Execution unsupported");
  await expect(page.getByTestId("provider-huggingface-inference")).toContainText("Remote image and audio inference");
  await assertNoStoredSecrets(page);
});

test("renders explicit administrator fallback separately from a personal key", async ({ page }) => {
  await page.route("**/trpc/models.getProviders**", async route => {
    const response = await route.fetch();
    const body: { result: { data: ModelProvider[] } } = await response.json();
    body.result.data = body.result.data.map(provider => provider.id === "openai" ? { ...provider, source: "operator", hasKey: false, available: true, operatorFallbackEnabled: true } : provider);
    await route.fulfill({ response, json: body });
  });
  await signIn(page, email, "/pipelines");
  await page.goto("/models");
  const card = page.getByTestId("provider-openai");
  await expect(card).toContainText("Operator-funded access");
  await expect(card.getByRole("button", { name: "Add personal key", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Remove OpenAI personal key", exact: true })).toHaveCount(0);
  await expect(card).not.toContainText("Personal key saved");
});

test("fails closed for unreadable status requests and clears failed-save drafts without displaying upstream secrets", async ({ page }) => {
  await signIn(page);
  await page.route("**/trpc/toolsV2.setProviderKey", route => route.fulfill({ status: 400, contentType: "application/json", json: { error: { message: `Echo ${key}`, code: -32600, data: { code: "BAD_REQUEST", httpStatus: 400 } } } }));
  const card = page.getByTestId("provider-openai");
  await card.getByRole("button", { name: "Add personal key", exact: true }).click();
  await card.getByLabel("OpenAI personal API key").fill(key);
  await card.getByRole("button", { name: "Save personal key", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("Could not save the personal key");
  await expect(card.getByLabel("OpenAI personal API key")).toHaveValue("");
  await expect(page.locator("body")).not.toContainText(key);
  await page.route("**/trpc/models.getProviders**", route => route.abort());
  await page.getByRole("button", { name: "Refresh provider status", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Provider status unavailable" })).toContainText("Provider status unavailable");
  await expect(page.getByTestId("provider-openai")).toHaveCount(0);
  await assertNoStoredSecrets(page);
});

test("discards an old owner's late provider response and key draft before React account state catches up", async ({ page, context, request }) => {
  await signIn(page);
  const other = `provider-browser-${randomUUID()}@integration.flowmind.test`;
  emails.push(other);
  expect((await request.post(`${process.env.API_URL}/trpc/auth.register`, { data: { email: other, password, name: "Other Account" } })).status()).toBe(200);
  const isolated = await context.browser()!.newContext();
  const replacement = await signIn(await isolated.newPage(), other, "/pipelines");
  const card = page.getByTestId("provider-openai");
  await card.getByRole("button", { name: "Add personal key", exact: true }).click();
  await card.getByLabel("OpenAI personal API key").fill(key);
  let held = false;
  let release!: () => void;
  let observed!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { observed = resolve; });
  await page.route("**/trpc/models.getProviders**", async route => {
    if (held) { await route.continue(); return; }
    held = true;
    const response = await route.fetch();
    observed();
    await gate;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Refresh provider status", exact: true }).click();
  await started;
  try {
    await expect(card.getByLabel("OpenAI personal API key")).toBeDisabled();
    await expect(card.getByRole("button", { name: "Save personal key", exact: true })).toBeDisabled();
    await context.addCookies(await isolated.cookies());
    await page.evaluate(user => {
      localStorage.setItem("flowmind_user", JSON.stringify(user));
      window.dispatchEvent(new Event("flowmind:auth-changed"));
    }, replacement.result.data.user);
    await expect(page.locator('input[id^="provider-key-"]')).toHaveCount(0);
    release();
    await expect(page.getByTestId("provider-openai")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("provider-openai")).toContainText("Personal key required");
    await assertNoStoredSecrets(page);
  } finally { release(); await isolated.close(); }
});

test("does not select a cloud model after its editor is cancelled during the saved-key status refresh", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await signIn(page, email, "/chat");
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  const trigger = page.getByRole("button", { name: "Choose model", exact: true });
  await trigger.click();
  await page.getByRole("button", { name: /^GPT-4o · OpenAI · Personal key required$/ }).click();
  let release!: () => void;
  let observed!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { observed = resolve; });
  await page.route("**/trpc/models.getProviders**", async route => {
    const response = await route.fetch();
    observed();
    await gate;
    await route.fulfill({ response });
  });
  try {
    await page.getByLabel("OpenAI personal API key").fill(key);
    await page.getByRole("button", { name: "Save personal key", exact: true }).click();
    await started;
    await expect(page.getByLabel("OpenAI personal API key")).toHaveValue("");
    await expect(page.getByLabel("OpenAI personal API key")).toBeDisabled();
    await page.getByRole("button", { name: "Close model selector", exact: true }).click({ position: { x: 600, y: 500 } });
    await expect(page.getByRole("dialog", { name: "Choose inference model", exact: true })).toHaveCount(0);
    const completed = page.waitForResponse(response => response.url().includes("/trpc/models.getProviders"));
    release();
    expect((await completed).status()).toBe(200);
    await trigger.click();
    await expect(page.getByRole("button", { name: /^GPT-4o · OpenAI · Personal key saved$/ })).toBeEnabled();
    await expect(trigger).toContainText("Default local model");
    await page.getByRole("button", { name: "Close model selector", exact: true }).click({ position: { x: 600, y: 500 } });
    const owner = await prisma.user.findUniqueOrThrow({ where: { email } });
    const saved = await prisma.providerCredential.findUniqueOrThrow({ where: { userId_provider: { userId: owner.id, provider: "openai" } } });
    expect(saved.encryptedValue).not.toContain(key);
    await assertNoStoredSecrets(page);
    expect(errors).toEqual([]);
  } finally { release(); }
});

test("keeps missing-key cloud choices visible, clears selector drafts, and sends an explicit provider/model pair", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await signIn(page, email, "/chat");
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  const trigger = page.getByRole("button", { name: "Choose model", exact: true });
  await expect(trigger).toBeEnabled();
  await expect(trigger).toContainText("Default local model");
  await trigger.click();
  const choice = page.getByRole("button", { name: /^GPT-4o · OpenAI · Personal key required$/ });
  await expect(choice).toBeEnabled();
  await choice.click();
  await page.getByLabel("OpenAI personal API key").fill(key);
  await page.getByRole("button", { name: "Show OpenAI key", exact: true }).click();
  await page.getByRole("button", { name: "Close model selector", exact: true }).click({ position: { x: 600, y: 500 } });
  await expect(page.getByRole("dialog", { name: "Choose inference model", exact: true })).toHaveCount(0);
  await trigger.click();
  await choice.click();
  await expect(page.getByLabel("OpenAI personal API key")).toHaveValue("");
  await expect(page.getByLabel("OpenAI personal API key")).toHaveAttribute("type", "password");
  await page.getByLabel("OpenAI personal API key").fill(key);
  await page.getByRole("button", { name: "Save personal key", exact: true }).click();
  await expect(trigger).toContainText("GPT-4o · openai");
  let sent: unknown;
  await page.route("**/trpc/chat.sendMessage", async route => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 400, contentType: "application/json", json: { error: { message: "Offline fixture prevents paid inference", code: -32600, data: { code: "BAD_REQUEST", httpStatus: 400 } } } });
  });
  await page.getByPlaceholder("Type a message...").fill("Fixture selection only");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => sent).toMatchObject({ model: "gpt-4o", provider: "openai", content: "Fixture selection only" });
  await assertNoStoredSecrets(page);
  expect(errors).toEqual([]);
});
