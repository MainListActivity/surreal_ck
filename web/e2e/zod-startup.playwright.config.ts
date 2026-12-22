import { defineConfig } from "@playwright/test";

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: ".",
  testMatch: "zod-startup.spec.ts",
  workers: 1,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  outputDir: "../test-results/zod-startup",
  use: { browserName: "chromium", serviceWorkers: "block", trace: "retain-on-failure",
    ...(executablePath ? { launchOptions: { executablePath } } : {}) },
});
