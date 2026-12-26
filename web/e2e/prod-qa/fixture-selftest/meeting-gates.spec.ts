// 真实 Web 构建 + 假会话；所有请求由本地 Playwright 接管，没有生产、IdP 或 SFU 流量。
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { fixtureBuildEnv } from "../fixture/runtime-config";

const web = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const origin = "https://meeting-fixture.invalid";
let dist: string;

test.use({ trace: "off", screenshot: "off", video: "off", serviceWorkers: "block", locale: "zh-CN" });
test.beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "sck-meeting-qa-"));
  // 真实 Svelte 发布构建；不加载仓库 .env，不继承 QA 身份、部署配置或站点密钥。
  // 页面没有运行配置就不启动，所以经发布构建的同一注入路径给一份合成配置。
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import {build} from "vite"; await build({envFile:false,logLevel:"error",build:{outDir:process.argv[1],emptyOutDir:false}});', dist
  ], { cwd: web, env: { PATH: process.env.PATH, HOME: dist, NODE_ENV: "production", ...fixtureBuildEnv(origin) }, timeout: 90_000, stdio: "pipe" });
});
test.afterAll(async () => { if (dist) await rm(dist, { recursive: true, force: true }); });

async function mount(page: Page, room: "guest" | "roster", mode: "guest" | "consent" | "revoked" = "guest") {
  const counts = { session: 0, writes: 0, mediaGrants: 0, websocketCommands: 0, passChecks: 0 };
  await page.context().routeWebSocket(/.*/, socket => { socket.onMessage(() => { counts.websocketCommands++; }); });
  await page.context().route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (req.method() !== "GET") { counts.writes++; return route.abort(); }
    if (url.origin !== origin) return route.abort();
    if (path.endsWith("/credentials")) { counts.mediaGrants++; return route.abort(); }
    if (path === "/api/meeting/roster/pass-status" && mode === "revoked") { counts.passChecks++; return route.fulfill({ json: { status: "revoked" } }); }
    if (path === "/api/meeting/roster/session") {
      counts.session++;
      return mode === "consent"
        ? route.fulfill({ json: { meetingId: "fixture-only", title: "合成录制会议", name: "测试席位", state: "admitted", recording: true, ended: false, polls: [] } })
        : route.fulfill({ status: 401, json: { error: "unavailable" } });
    }
    if (path === "/api/meeting/roster/statements") return route.fulfill({ json: { meetingId: "fixture-only", statements: [] } });
    const file = path === `/meeting/${room}` ? join(dist,"index.html")
      : /^\/assets\/[\w.-]+$/.test(path) ? resolve(dist, "." + path) : undefined;
    if (!file || !file.startsWith(dist + sep)) return route.abort();
    const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "application/octet-stream";
    try { return await route.fulfill({ body: await readFile(file), contentType }); } catch { return route.abort(); }
  });
  await page.goto(`${origin}/meeting/${room}?lang=zh${room === "guest" ? "#synthetic-guest" : mode === "revoked" ? "#pass=synthetic-roster" : ""}`);
  return counts;
}

test("M06 访客匿名预检显示等候室入口，不自动入场或开启设备", async ({ page }) => {
  // enumerateDevices 不打开设备；getUserMedia/getDisplayMedia 即使申请被拒也计入。
  await page.addInitScript(() => {
    const capture = () => { document.documentElement.dataset.attemptedCapture = "yes"; return Promise.reject(new Error("fixture only")); };
    Object.defineProperties(navigator.mediaDevices, { getUserMedia: { value: capture }, getDisplayMedia: { value: capture } });
  });
  const c = await mount(page, "guest");
  await expect(page.getByRole("heading", { name: "访客会议" })).toBeVisible();
  await expect(page.getByRole("button", { name: "进入等候室" })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toBeVisible();
  expect(await page.locator("html").getAttribute("data-attempted-capture")).toBeNull();
  expect(c.writes).toBe(0);
});

test("M13 正式会议：未确认时不申请媒体凭据", async ({ page }) => {
  const c = await mount(page, "roster", "consent");
  const consent = page.getByRole("checkbox", { name: "我已知情并确认进入录制会议" });
  await expect(consent).toBeVisible();
  await expect(consent).not.toBeChecked();
  await expect(page.getByText("本会议将录制音视频", { exact: false })).toBeVisible();
  expect(c.session).toBeGreaterThan(0);
  expect(c.writes).toBe(0);
  expect(c.mediaGrants).toBe(0);
  expect(c.websocketCommands).toBe(0);
});


test("M08 合成已作废凭条：清除片段、停止在告知页，不显示可提交的入场表单", async ({ page }) => {
  const c = await mount(page, "roster", "revoked");
  await expect(page.getByRole("alert").filter({ hasText: "该参会凭证已作废" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  expect(c.passChecks).toBe(1);
  await expect(page.locator("form")).toHaveCount(0);
  expect(c.writes).toBe(0);
  expect(c.mediaGrants).toBe(0);
});
