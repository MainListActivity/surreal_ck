import { defineConfig } from "@playwright/test";

// 生产静默续期真实时间验收。无 webServer——目标恒为 https://l.maplayer.top。
// 前置：#52/#774 已部署、网页密码登录 TTL 已缩到 3600、QA_RENEW_* 凭据就绪。
// 单 worker、超长 timeout——happy path 要跨越一次真实票据自然到期（65+ 分钟）。
export default defineConfig({
  testDir: ".",
  testMatch: /items\/.*\.spec\.ts/,
  timeout: 120 * 60 * 1000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.QA_BASE_URL ?? "https://l.maplayer.top",
    browserName: "chromium",
    locale: "zh-CN",
    // 合成流量标记（edge 打 syn=1），与日常巡检同一先例。
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SckSynth/1",
    // 自动取证全关（公开仓库审计先例）；证据只来自 spec 显式截图与结构化 JSONL。
    screenshot: "off",
    trace: "off",
    video: "off",
  },
  // outputDir 相对本 config 所在目录解析；必须回到 web/test-results，artifact staging 才会收录显式截图。
  outputDir: "../../test-results/prod-renewal",
});
