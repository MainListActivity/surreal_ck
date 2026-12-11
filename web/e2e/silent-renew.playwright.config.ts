import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "silent-renew.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  outputDir: "../test-results/silent-renew",
  use: { browserName: "chromium", locale: "zh-CN", serviceWorkers: "block", trace: "on", screenshot: "on" },
});
