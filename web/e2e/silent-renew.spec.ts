/**
 * iframe 静默续期真浏览器测试（dot 复核硬要求：不许只用 mock）。
 * harness：进程内 node:http 服务器同时扮演——父页宿主、假 IdP（/idp/authorize）、
 * 真实静默回调页（public/silent-callback.html 原文）、令牌代理（/api/auth/token）。
 * 四个负例：错窗口、错 state、中途切换 IdP 账号、丢 cookie（安全回退不循环）。
 */
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

declare global {
  interface Window {
    runRenewal?: () => Promise<unknown>;
    renewalResult?: unknown;
  }
}

const b64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64url");
const fakeJwt = (payload: Record<string, unknown>) =>
  `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;

const ISSUER_PATH = "/idp";
const ORIGINAL_SUB = "user-original";

type IdpMode = "ok" | "wrong_state" | "login_required" | "hang";
type TokenMode = "ok" | "switched_sub" | "switched_access_only" | "network_error";

const state = {
  idpMode: "ok" as IdpMode,
  tokenMode: "ok" as TokenMode,
  capturedNonce: "",
  capturedState: "",
  tokenRequests: 0,
  authorizeRequests: 0,
};

let server: Server;
let origin = "";

const parentPage = () => `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">
import { silentRenewal } from "/silent-renew.js";
window.renewalResult = undefined;
window.runRenewal = async () => {
  try {
    window.renewalResult = await silentRenewal({
      issuer: "${origin}${ISSUER_PATH}",
      clientId: "web-test",
      audience: "aud-test",
      redirectUri: "${origin}/silent-callback.html",
      tokenEndpoint: "${origin}/api/auth/token",
      expectedSubject: "${ORIGINAL_SUB}",
      timeoutMs: 2500,
    });
  } catch (error) {
    window.renewalResult = { kind: "harness_exception", reason: String(error) };
  }
  return window.renewalResult;
};
</script>
</body></html>`;

const evilPage = () => `<!doctype html><html><body><script>
// 错窗口负例：非续期 iframe 的窗口伪造 oidc-client 消息——state 用真值（从 query 传入），
// 唯一能拦截的就是三重绑定里的 event.source 检查。
const state = new URLSearchParams(window.location.search).get("state") ?? "";
window.parent.postMessage({
  source: "oidc-client",
  url: "${origin}/silent-callback.html?code=evil-code&state=" + encodeURIComponent(state),
  keepOpen: false
}, "${origin}");
</script></body></html>`;

test.beforeAll(async () => {
  // 用 bun 把 TS 模块打成浏览器 ESM（被测代码本体，不是替身）
  if (!existsSync("/tmp/sr-build/silent-renew.js")) {
    execSync("bun build ./src/lib/silent-renew.ts --outdir /tmp/sr-build --target browser", {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
    });
  }
  const bundle = readFileSync("/tmp/sr-build/silent-renew.js", "utf8");
  const callbackHtml = readFileSync(
    fileURLToPath(new URL("../public/silent-callback.html", import.meta.url)),
    "utf8",
  );

  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(parentPage());
    } else if (url.pathname === "/silent-renew.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    } else if (url.pathname === "/silent-callback.html") {
      res.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      }).end(callbackHtml);
    } else if (url.pathname === "/evil.html") {
      res.writeHead(200, { "content-type": "text/html" }).end(evilPage());
    } else if (url.pathname === `${ISSUER_PATH}/authorize`) {
      state.authorizeRequests += 1;
      state.capturedNonce = url.searchParams.get("nonce") ?? "";
      state.capturedState = url.searchParams.get("state") ?? "";
      const redirect = url.searchParams.get("redirect_uri") ?? "";
      if (state.idpMode === "hang") {
        // 永不响应——验证超时回退
        return;
      }
      if (state.idpMode === "login_required") {
        res.writeHead(302, {
          location: `${redirect}?error=login_required&state=${encodeURIComponent(state.capturedState)}`,
        }).end();
        return;
      }
      const stateParam = state.idpMode === "wrong_state" ? "tampered-state" : state.capturedState;
      res.writeHead(302, {
        location: `${redirect}?code=fake-auth-code&state=${encodeURIComponent(stateParam)}`,
      }).end();
    } else if (url.pathname === "/api/auth/token") {
      state.tokenRequests += 1;
      if (state.tokenMode === "network_error") {
        res.writeHead(500).end("upstream down");
        return;
      }
      const sub = state.tokenMode === "switched_sub" ? "user-intruder" : ORIGINAL_SUB;
      // dot 二轮负例：id_token 正常但 access token 被换主体——写进应用的是 access token
      const accessSub = state.tokenMode === "switched_access_only" ? "user-intruder" : sub;
      const now = Math.floor(Date.now() / 1000);
      const idToken = fakeJwt({
        iss: `${origin}${ISSUER_PATH}`,
        sub,
        nonce: state.capturedNonce,
        aud: "web-test",
        iat: now,
        exp: now + 3600,
      });
      const accessToken = fakeJwt({ sub: accessSub, exp: now + 3600, iss: `${origin}${ISSUER_PATH}` });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        access_token: accessToken,
        id_token: idToken,
        expires_in: 3600,
        token_type: "Bearer",
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  state.idpMode = "ok";
  state.tokenMode = "ok";
  state.capturedNonce = "";
  state.capturedState = "";
  state.tokenRequests = 0;
  state.authorizeRequests = 0;
});

const runInPage = async (page: import("@playwright/test").Page) => {
  await page.goto(`${origin}/`);
  await page.evaluate(() => { void window.runRenewal!(); });
  await page.waitForFunction(() => window.renewalResult !== undefined, null, { timeout: 8000 });
  return (await page.evaluate(() => window.renewalResult)) as { kind: string; reason?: string };
};

test("正路对照：三重绑定全对 + nonce/iss/sub 匹配 → renewed", async ({ page }) => {
  const result = await runInPage(page);
  expect(result.kind).toBe("renewed");
  expect(state.authorizeRequests).toBe(1);
  expect(state.tokenRequests).toBe(1);
});

test("负例一·错窗口：伪造消息连 state 都是真的，仅靠 event.source 绑定拒收", async ({ page }) => {
  state.idpMode = "hang"; // 真 IdP 不应答——若错窗口消息被采纳即误判 renewed
  await page.goto(`${origin}/`);
  await page.evaluate(() => { void window.runRenewal!(); });
  // 等续期真的发出了 authorize（state 此刻已被服务器捕获），
  // 再用「正确 state + 错误窗口」的伪造消息进攻——唯一防线是 source 绑定。
  await expect.poll(() => state.authorizeRequests, { timeout: 4000 }).toBe(1);
  const realState = state.capturedState;
  expect(realState.length).toBeGreaterThan(10);
  await page.evaluate((s) => {
    const evil = document.createElement("iframe");
    evil.src = `/evil.html?state=${encodeURIComponent(s)}`;
    document.body.appendChild(evil);
  }, realState);
  await page.waitForFunction(() => window.renewalResult !== undefined, null, { timeout: 8000 });
  const result = (await page.evaluate(() => window.renewalResult)) as { kind: string; reason?: string };
  expect(result.kind).toBe("transient"); // 超时回退，绝不被错窗口喂票
  expect(result.kind).not.toBe("renewed");
  expect(state.tokenRequests).toBe(0); // 伪造的 evil-code 从未被兑换
});

test("负例二·错 state：IdP 回跳 state 被篡改 → 回调拒收，超时安全回退", async ({ page }) => {
  state.idpMode = "wrong_state";
  const result = await runInPage(page);
  expect(result.kind).toBe("transient");
  expect(result.reason).toBe("iframe_timeout");
  expect(state.tokenRequests).toBe(0); // 错 state 的码从未被兑换
});

test("负例三·中途切换 IdP 账号：id_token sub 换人 → login_required，不写会话", async ({ page }) => {
  state.tokenMode = "switched_sub";
  const result = await runInPage(page);
  expect(result.kind).toBe("login_required");
  expect(state.tokenRequests).toBe(1); // 票换了但核验拦下——绝不写会话
});

test("负例四·丢 cookie（IdP 会话失效）：error=login_required → 安全回退，不循环", async ({ page }) => {
  state.idpMode = "login_required";
  const result = await runInPage(page);
  expect(result.kind).toBe("login_required");
  expect(state.tokenRequests).toBe(0); // 不拿错误码去换票
  // 不循环的证明：一次续期只发起一次 authorize——调用方的回退是交互登录而非再试
  expect(state.authorizeRequests).toBe(1);
});

test("负例五·换票上游 5xx：归 transient 网络类，留给下周期重试", async ({ page }) => {
  state.tokenMode = "network_error";
  const result = await runInPage(page);
  expect(result.kind).toBe("transient");
  expect(result.reason).toContain("token_exchange");
});

test("负例六·id_token 正常但 access token 换主体：零写入、零重认证（dot 二轮）", async ({ page }) => {
  state.tokenMode = "switched_access_only";
  const result = await runInPage(page);
  expect(result.kind).toBe("login_required");
  expect(state.tokenRequests).toBe(1); // 票换了但 access 核验拦下——绝不写会话
});

test("合成标记泄漏审计：回调页除文档自身外零网络请求（无 RUM/边缘/应用回传）", async ({ page }) => {
  const marker = `leakprobe-${Date.now()}-xqz`;
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  // 直接以带标记的查询串加载真实回调页（生产同一份静态文件）
  await page.goto(`${origin}/silent-callback.html?code=${marker}&state=probe`);
  await page.waitForTimeout(1200);
  // 唯一请求必须是文档本身；页面零依赖零脚本外联——标记不可能经 RUM/beacon 外泄
  const outbound = requests.filter((u) => !u.includes("/silent-callback.html"));
  expect(outbound).toEqual([]);
  // 标记本身不出现在任何子资源请求里
  expect(requests.filter((u) => u.includes(marker) && !u.includes("/silent-callback.html"))).toEqual([]);
  // 页面无外链脚本（CF Web Analytics 自动注入的 beacon 若存在会出现在 DOM）；
  // 生产 _headers 的 CSP（script-src 'unsafe-inline'）进一步阻断一切外链脚本执行
  const externalScripts = await page.evaluate(() =>
    Array.from(document.querySelectorAll("script[src]")).map((s) => (s as HTMLScriptElement).src));
  expect(externalScripts).toEqual([]);
});
