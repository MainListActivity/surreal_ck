import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "self-host-web-runtime.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  outputDir: "../test-results/self-host-web-runtime",
  use: { browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure" },
});
