import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: ["chunk-retention.spec.ts"],
  timeout: 180_000,
  workers: 1,
  use: { browserName: "chromium" },
});
