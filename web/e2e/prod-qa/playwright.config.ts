import { defineConfig } from "@playwright/test";

// 生产只读优先的登录态验收。无 webServer——目标由 QA_BASE_URL 决定。
// QA_FIXTURE=1 时由 fixture server（见 fixture/）提供假 IdP 验证脚本逻辑。
export default defineConfig({
  testDir: ".",
  testMatch: /(items|fixture-selftest)\/.*\.spec\.ts/,
  testIgnore: /items\/a11y-gate\.spec\.ts/,
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }], ["list"]] : [["list"]],
  use: {
    baseURL: process.env.QA_BASE_URL ?? "https://l.maplayer.top",
    browserName: "chromium",
    locale: "zh-CN",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "off",
  },
  outputDir: "test-results/prod-qa",
});
