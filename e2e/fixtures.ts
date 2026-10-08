import { test as base, expect } from "@playwright/test";
import { setTimeout } from "node:timers/promises";

export { expect };
export type { Page } from "@playwright/test";

export const test = base.extend<{ apiBudget: void }>({
  apiBudget: [async ({ request }, use) => {
    const health = await request.get(`${process.env.API_URL}/health`);
    const remaining = Number(health.headers()["x-ratelimit-remaining"]);
    const reset = Number(health.headers()["x-ratelimit-reset"]);
    expect(Number.isFinite(remaining)).toBe(true);
    expect(Number.isFinite(reset) && reset >= 0 && reset <= 60).toBe(true);
    // Every browser shares the loopback IP; pace journeys without bypassing the real limiter.
    if (remaining < 150) {
      await setTimeout((reset + 1) * 1000);
      const renewed = await request.get(`${process.env.API_URL}/health`);
      expect(renewed.status()).toBe(200);
      expect(Number(renewed.headers()["x-ratelimit-remaining"])).toBeGreaterThanOrEqual(150);
    } else {
      expect(health.status()).toBe(200);
    }
    await use();
  }, { auto: true, timeout: 70_000 }],
});
