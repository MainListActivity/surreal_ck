// 生产自愈实证：起一个云主持人+云访客的会议，SIGSTOP 冻结主持人渲染进程 60 秒
// （越过 45s 租约必被 prune），SIGCONT 恢复后观察是否自愈续会。
// 判据：恢复后 30 秒内主持人心跳重登 200 且会议页面仍在会（无 ended 文案）。
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import fs from "node:fs";

const owner = fs.readFileSync("/home/ubuntu/qa-d45/owner-password", "utf8").trim();
const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
await page.goto("https://l.maplayer.top/", { waitUntil: "domcontentloaded" });
// 登录
if (await page.locator('input[type="email"]').count()) {
  await page.fill('input[type="email"]', "qa-d45-owner@qa.maplayer.top");
  await page.fill('input[type="password"]', owner);
  await page.click('button[type="submit"]');
  await page.waitForTimeout(6000);
}
log("navigating to meeting create");
await page.goto("https://l.maplayer.top/w/qa-d45-live2/meetings", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
await page.click('button[data-testid="meeting-create-guest"]');
await page.waitForTimeout(8000);
const link = await page.locator('input[readonly]').first().inputValue().catch(() => "");
log(`meeting-created link=${link ? "yes" : "no"}`);
fs.writeFileSync("/home/ubuntu/qa-d45/freeze-before-link.txt", link);
// 等 20 秒确认心跳链稳定
await page.waitForTimeout(20000);
const inMeeting1 = await page.locator('text=结束会议').count();
log(`pre-freeze in-meeting=${inMeeting1}`);
// 找渲染进程 pid：playwright chromium —— 用 pgrep 找最近的 renderer 不行，直接冻结整个 browser 进程树
const browserPid = browser.process()?.pid;
const descendants = (pid) => {
  const kids = execSync(`ps -eo pid,ppid | awk -v p="${pid}" '$2==p{print $1}'`).toString().trim().split("\n").filter(Boolean);
  return [...kids, ...kids.flatMap(descendants)];
};
const all = [String(browserPid), ...descendants(String(browserPid))];
log(`freezing browser tree pids=${all.join(",")} for 60s`);
for (const p of all) try { execSync(`kill -STOP ${p}`); } catch {}
const freezeStart = Date.now();
await new Promise((r) => setTimeout(r, 60000));
for (const p of all) try { execSync(`kill -CONT ${p}`); } catch {}
log(`resumed after ${Math.round((Date.now() - freezeStart) / 1000)}s`);
// 观察 60 秒：每 10 秒检查会议状态
for (let i = 0; i < 6; i++) {
  await new Promise((r) => setTimeout(r, 10000));
  const ended = await page.locator('text=已结束\\|text=session has ended\\|text=离开会议').count().catch(() => -1);
  const inMeeting = await page.locator('text=结束会议').count().catch(() => -1);
  log(`t+${(i + 1) * 10}s in-meeting=${inMeeting} ended-ish=${ended}`);
}
await page.screenshot({ path: "/home/ubuntu/qa-d45/freeze-before-after.png" });
log("done");
await browser.close();
process.exit(0);
