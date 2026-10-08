import { test, expect } from "./fixtures";

test("API health endpoint returns ok", async ({ request }) => {
  const resp = await request.get(`${process.env.API_URL}/health`);
  expect(resp.ok()).toBe(true);
  const body = await resp.json();
  expect(body).toMatchObject({ status: "ok", version: "0.1.0" });
  expect(typeof body.uptime).toBe("number");
});

test("Login page loads and shows sign-in form", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByText("Welcome back")).toBeVisible({ timeout: 10_000 });
});

test("Metrics endpoint returns prometheus format", async ({ request }) => {
  expect((await request.get(`${process.env.API_URL}/metrics`)).status()).toBe(401);
  const resp = await request.get(`${process.env.API_URL}/metrics`, { headers: { Authorization: `Bearer ${process.env.AGENT_API_KEY}` } });
  expect(resp.ok()).toBe(true);
  const text = await resp.text();
  expect(text).toContain("nodejs_version_info");
  expect(resp.headers()["content-type"]).toContain("text/plain");
});
