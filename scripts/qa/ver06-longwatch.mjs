// VER-06 长期运行+续约观测采样器：每 10 分钟采样 runtime + 投递 qa-probe 测延迟
// 运行 3.5h。token 70 分钟自刷新（headless 登录）。输出 JSONL。
import { login } from "./vo-drive.mjs";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const KEY = fs.readFileSync("/tmp/ver06-employee-key", "utf8").trim();
const OUT = "/home/ubuntu/qa-d45/ver06-longwatch.jsonl";
const INTERVAL = 10 * 60_000;
const END = Date.now() + 3.6 * 3600_000;
let token = null, tokenAt = 0, browser = null, page = null;

async function ensureToken() {
  if (token && Date.now() - tokenAt < 60 * 60_000) return;
  if (browser) await browser.close().catch(() => {});
  ({ browser, page } = await login());
  await page.goto(`${BASE}/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
  tokenAt = Date.now();
}
const emit = (row) => fs.appendFileSync(OUT, JSON.stringify(row) + "\n");
emit({ kind: "watch-start", at: new Date().toISOString(), employee: KEY });
while (Date.now() < END) {
  try {
    await ensureToken();
    const H = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const rt = await fetch(`${BASE}/api/internal/workspaces/${SLUG}/employees/${KEY}/runtime`, { headers: H });
    const rtj = await rt.json().catch(() => ({}));
    // qa-probe 延迟测量
    const t0 = Date.now();
    const probe = await fetch(`${BASE}/api/internal/workspaces/${SLUG}/employees/${KEY}/triggers`, {
      method: "POST", headers: H, body: JSON.stringify({ idempotencyKey: `ver06-longwatch-${Date.now().toString(36)}`, payloadRef: "longwatch" }),
    });
    const pj = await probe.json().catch(() => ({}));
    emit({ kind: "sample", at: new Date().toISOString(), runtime: {
      instanceId: rtj.instanceId, generation: rtj.generation, usable: rtj.usable,
      sessionPresent: rtj.sessionPresent, connectionCount: rtj.connectionCount,
      probeCode: rtj.probeCode, closeConfirmed: rtj.closeConfirmed, sampledAt: rtj.sampledAt,
    }, probe: { status: probe.status, outcome: pj.outcome, latencyMs: Date.now() - t0, error: pj.error } });
  } catch (e) {
    emit({ kind: "sample-error", at: new Date().toISOString(), error: String(e).slice(0, 120) });
  }
  await new Promise((r) => setTimeout(r, INTERVAL));
}
emit({ kind: "watch-end", at: new Date().toISOString() });
if (browser) await browser.close().catch(() => {});
console.log("watch-done");
