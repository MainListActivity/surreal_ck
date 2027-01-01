import { defineConfig } from "@playwright/test";

// 浏览器门禁针对本地构建产物：无障碍与双语付款入口。
export default defineConfig({
  testDir: ".",
  testMatch: /items\/(?:a11y-gate|paddle-payment-link|download-release)\.spec\.ts/,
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
