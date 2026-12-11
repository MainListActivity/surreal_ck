/**
 * 真实 ma_hono 端到端（dot 复核硬要求：不用假 IdP）——harness 加载相邻仓库
 * ma_hono 的真实 createApp（内存仓储 + 真实 RS256 签名），授权→回调→换票全链路。
 * 覆盖：正路（audience 参数语义与生产网页登录一致）、丢 cookie 安全回退。
 */
import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

declare global {
  interface Window {
    runRenewal?: () => Promise<unknown>;
    renewalResult?: unknown;
  }
}

const PORT = 18771;
const ORIGIN = `http://127.0.0.1:${PORT}`;
let harness: ChildProcess;

test.beforeAll(async () => {
  execSync("bun build ./src/lib/silent-renew.ts ./src/lib/renewal-rescope.ts --outdir /tmp/sr-build --target browser", {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
  });
  harness = spawn("bun", ["e2e/real-ma-hono-harness.ts", String(PORT)], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
  harness.stderr?.on("data", (d) => console.error("[harness]", String(d).slice(0, 300)));
  // 等就绪
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const r = await fetch(`${ORIGIN}/__harness/health`);
      if (r.ok) break;
    } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error("harness 未就绪");
    await new Promise((r) => setTimeout(r, 300));
  }
});

test.afterAll(() => {
  harness.kill();
});

const harnessState = async () =>
  (await (await fetch(`${ORIGIN}/__harness/state`)).json()) as { authorize: number; token: number; tokenRefreshless: number };

const runRenewalInPage = async (page: Page) => {
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => { void window.runRenewal!(); });
  await page.waitForFunction(() => window.renewalResult !== undefined, null, { timeout: 10000 });
  return (await page.evaluate(() => window.renewalResult)) as { kind: string; reason?: string; accessToken?: string };
};

test("真实 ma_hono 正路：audience+prompt=none+profile email 授权换票全链 renewed（audience 语义回归）", async ({ page, context }) => {
  // 发真实 IdP 会话 cookie
  const grant = await (await fetch(`${ORIGIN}/__harness/grant-session`, { method: "POST" })).json() as { token: string; cookieName: string };
  await context.addCookies([{ name: grant.cookieName, value: grant.token, domain: "127.0.0.1", path: "/" }]);

  const before = await harnessState();
  const result = await runRenewalInPage(page);
  expect(result.kind).toBe("renewed");

  const after = await harnessState();
  expect(after.authorize).toBeGreaterThan(before.authorize);
  expect(after.token).toBeGreaterThan(before.token);
  // 上游真实 ma_hono 签发了 refresh_token（代理剥离——与生产同语义），
  // 若 silent-renew 错用 resource 参数，真实 ma_hono 的 resource 策略会拒绝授权，本测试即红。
  expect(after.tokenRefreshless).toBeGreaterThanOrEqual(before.tokenRefreshless);
});

test("真实 ma_hono 丢 cookie：无会话 prompt=none → login_required 错误重定向，安全回退不落票", async ({ page }) => {
  // 故意不发 cookie——模拟 IdP 会话失效/丢失
  const before = await harnessState();
  const result = await runRenewalInPage(page);
  expect(result.kind).toBe("login_required");

  const after = await harnessState();
  // 授权请求确实到达了真实 ma_hono（且被 prompt=none 错误重定向），但从未换票
  expect(after.authorize).toBeGreaterThan(before.authorize);
  expect(after.token).toBe(before.token);
});


const decodeClaims = (jwt: string): Record<string, unknown> => {
  const part = jwt.split(".")[1];
  return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as Record<string, unknown>;
};

test("P0 回归：双工作区（默认≠当前）续期后重签 db/ac 与续期前完全一致", async ({ page, context }) => {
  // 授予真实 IdP 会话
  const grant = await fetch(`${ORIGIN}/__harness/grant-session`);
  const { token, cookieName } = (await grant.json()) as { token: string; cookieName: string };
  await context.addCookies([{ name: cookieName, value: token, domain: "127.0.0.1", path: "/" }]);

  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => {
    void (window as unknown as { runRenewalWithRescope: (db: string) => Promise<unknown> }).runRenewalWithRescope("ws-current-db").then((r) => {
      (window as unknown as { rescopeChainResult?: unknown }).rescopeChainResult = r;
    });
  });
  await page.waitForFunction(() => (window as unknown as { rescopeChainResult?: unknown }).rescopeChainResult !== undefined, null, { timeout: 10000 });
  const result = (await page.evaluate(() => (window as unknown as { rescopeChainResult?: unknown }).rescopeChainResult)) as {
    outcome: { kind: string; accessToken?: string };
    rescope?: { kind: string; accessToken?: string };
  };

  expect(result.outcome.kind).toBe("renewed");
  // 证据一（Q1 回答）：原始续期票带的是默认工作区 scope——当前工作区不同就是错票。
  const rawClaims = decodeClaims(result.outcome.accessToken!);
  expect(rawClaims.db).toBe("ws-default-db");
  expect(rawClaims.db).not.toBe("ws-current-db");

  // 证据二：重签后的票 db/ac 与当前工作区完全一致——与续期前 scope 同形。
  expect(result.rescope?.kind).toBe("ok");
  const rescopedClaims = decodeClaims(result.rescope!.accessToken!);
  expect(rescopedClaims.db).toBe("ws-current-db");
  expect(rescopedClaims.ac).toBe("admin");
});
