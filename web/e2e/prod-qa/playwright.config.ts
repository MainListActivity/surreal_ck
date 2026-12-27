import { defineConfig } from "@playwright/test";

// 生产只读优先的登录态验收。无 webServer——目标由 QA_BASE_URL 决定。
// QA_FIXTURE=1 时由 fixture server（见 fixture/）提供假 IdP 验证脚本逻辑。
export default defineConfig({
  testDir: ".",
  testMatch: /(items|manual|fixture-selftest)\/.*\.spec\.ts/,
  testIgnore: /items\/a11y-gate\.spec\.ts/,
  timeout: 120_000,
  retries: 0,
  workers: 1,
  // 557 结束后房间仍在保留期，工作区的回收站保护仍会生效。整组写验收最后才建会。
  ...(process.env.ITEM === "all-including-write" ? {
    projects: [
      { name: "workspace", testIgnore: [/items\/a11y-gate\.spec\.ts/, /guest-waiting-room-557\.spec\.ts$/] },
      { name: "guest", testMatch: /items\/guest-waiting-room-557\.spec\.ts$/ },
    ],
  } : {}),
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }], ["list"]] : [["list"]],
  use: {
    baseURL: process.env.QA_BASE_URL ?? "https://l.maplayer.top",
    // 合成监控运行时以固定 UA 标记流量（edge 据此在 RUM 打 syn=1 并排除出 API 指标）。
    ...(process.env.QA_SYNTH_UA ? { userAgent: process.env.QA_SYNTH_UA } : {}),
    browserName: "chromium",
    locale: "zh-CN",
    // 认证任务默认不产生自动取证数据（dot 公开仓库审计）：trace/截图/视频/HAR/storageState
    // 全关——它们都可能序列化 input 当前值。外发的只有白名单结构化结果：spec 显式截图
    //（page.screenshot 不受此配置影响）与 synth-summary.jsonl，均经脱敏验证闸口。
    screenshot: "off",
    trace: "off",
    video: "off",
  },
  outputDir: "test-results/prod-qa",
});
