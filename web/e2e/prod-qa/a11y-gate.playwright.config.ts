import { defineConfig } from "@playwright/test";

// a11y CI 门禁专用：只跑 a11y-gate.spec.ts，目标为本地构建产物。
export default defineConfig({
  testDir: ".",
  testMatch: /items\/a11y-gate\.spec\.ts/,
  timeout: 300_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    locale: "zh-CN",
    screenshot: "only-on-failure",
  },
  outputDir: "test-results/a11y-gate",
});
