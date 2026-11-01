import { defineConfig } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { randomBytes } from "node:crypto";

const env: Record<string, string> = Object.fromEntries(
  Object.entries(parseEnv(readFileSync(resolve(__dirname, ".env.example"), "utf8")))
    .filter((entry): entry is [string, string] => entry[1] !== undefined),
);
const testEnv = {
  ...env,
  AGENT_API_KEY: randomBytes(32).toString("hex"),
};
testEnv.INTERNAL_API_KEY = testEnv.AGENT_API_KEY;
testEnv.INTERNAL_API_TOKEN = testEnv.AGENT_API_KEY;
for (const key of Object.keys(process.env)) {
  if (/(_KEY|_SECRET|_TOKEN|^SMTP_|^STRIPE_|^SENTRY_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, testEnv);

export default defineConfig({
  testDir: ".",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  use: {
    baseURL: env.APP_URL,
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 1100 },
  },
  webServer: [
    {
      command: "pnpm --filter @flowmind/api exec tsx ../../e2e/api-bootstrap.ts",
      cwd: resolve(__dirname, ".."),
      env: testEnv,
      url: `${testEnv.API_URL}/health`,
      reuseExistingServer: false,
      timeout: 90_000,
    },
    {
      command: "pnpm --filter @flowmind/web exec next dev --hostname 127.0.0.1 --port 53000",
      cwd: resolve(__dirname, ".."),
      env: { ...testEnv, NODE_ENV: "development" },
      url: env.APP_URL,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
