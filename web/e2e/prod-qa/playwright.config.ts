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
    // 合成监控运行时以固定 UA 标记流量（edge 据此在 RUM 打 syn=1 并排除出 API 指标）。
    ...(process.env.QA_SYNTH_UA ? { userAgent: process.env.QA_SYNTH_UA } : {}),
    browserName: "chromium",
    locale: "zh-CN",
    screenshot: "only-on-failure",
    // trace 关闭 DOM 快照：快照会把 input 当前值（含登录密码）序列化进 trace 文本。
    // 失败排查仍有截图、action 日志与 console；凭证逐键输入见 helpers/auth.ts fillSecret。
    trace: { mode: "retain-on-failure", snapshots: false, screenshots: true },
    video: "off",
  },
  outputDir: "test-results/prod-qa",
});
