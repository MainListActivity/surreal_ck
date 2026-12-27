import type { Browser } from "@playwright/test";
import { claimsProbeNetwork } from "../../claims-portal-resource-meter";

export function databaseSdk(url: string) {
  return /\/database-sdk(?:-[\w-]+)?\.js$/u.test(new URL(url).pathname);
}

// 不保存请求内容或路径。仅在专项中复用刚签发、尚未作废的合成链接。
export async function probeClaimsEntry(browser: Browser, path: string, expected: "active" | "invalid") {
  if (!/^\/claims\/qa-[a-z0-9-]+\/[^/?#]+$/.test(path)) throw new Error("CLAIMS_QA_PATH_REQUIRED");
  const context = await browser.newContext({
    locale: "en-US", viewport: { width: 375, height: 812 }, serviceWorkers: "block",
  });
  const started = Date.now();
  let stage = "setup", sdk = 0, writes = 0, readyMs = 0, switchMs = 0, waiting = false;
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", claimsProbeNetwork);
    page.on("requestfailed", request => {
      const code = request.failure()?.errorText.match(/^net::ERR_[A-Z0-9_]+/)?.[0] ?? "other";
      console.log("CLAIMS_ENTRY_REQUEST_FAILED", request.resourceType(), code);
    });
    let status: Promise<string> | undefined;
    page.on("request", request => {
      if (databaseSdk(request.url())) sdk++;
      if (new URL(request.url()).pathname.startsWith("/api/claims-portal/") && request.method() !== "GET") writes++;
    });
    page.on("response", response => {
      if (new URL(response.url()).pathname !== path.replace(/^\/claims\//, "/api/claims-portal/") + "/status") return;
      status = response.json().then(data => response.ok() && data?.ok ? data.tokenStatus : "error").catch(() => "error");
    });
    stage = "navigation";
    const start = Date.now();
    await page.goto("https://l.maplayer.top" + path + "?lang=en", { waitUntil: "commit", timeout: 90000 });
    const portal = page.locator("#app main.portal");
    const ready = async (lang: "en" | "zh") => {
      stage = lang + "-application";
      await portal.locator("select").first().waitFor({ timeout: 90000 });
      stage = lang + "-form";
      if (expected === "invalid") {
        await portal.locator("section.warning strong").filter({ hasText: lang === "en" ? /link is invalid/i : /链接无效/ }).waitFor();
        return;
      }
      for (const key of ["name", "code"]) {
        await portal.locator('input[data-claim-identity="' + key + '"]:enabled').waitFor();
      }
      await portal.locator("button.primary:disabled").waitFor();
      stage = lang + "-widget";
      const widget = portal.locator(".verification-status");
      await widget.waitFor();
      // 只观察宿主页面的组件挂载和状态，不访问验证框内部。
      await portal.locator('input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]').first()
        .waitFor({ state: "attached", timeout: 60000 });
      if (lang === "zh") waiting ||= await widget.getByText(/正在加载安全验证|等待/).count() > 0;
      await widget.locator('[role="status"]').filter({ hasText: lang === "en" ? /Complete the security verification|^$/i : /请完成安全验证|^$/ }).waitFor({ state: "attached", timeout: 60000 });
      if (await widget.getByRole("alert").count()) throw new Error();
    };
    stage = "english";
    await ready("en");
    stage = "link-status";
    if (await status !== expected) throw new Error();
    readyMs = Date.now() - start;
    stage = "language";
    const switched = Date.now();
    await portal.locator("select").first().selectOption("zh");
    await page.locator('#app main.portal[lang^="zh"]').waitFor();
    if (expected === "active") waiting = await portal.locator(".verification-status button[aria-disabled=true]").count() > 0;
    await ready("zh");
    switchMs = Date.now() - switched;
    stage = "resource-check";
    if (sdk || writes) throw new Error();
    stage = "complete";
  } catch {
    throw new Error("CLAIMS_ENTRY_FAILED_" + stage);
  } finally {
    console.log("CLAIMS_ENTRY", JSON.stringify({ expected, stage, elapsedMs: Date.now() - started, readyMs, switchMs, sdk, writes, waiting }));
    await context.close();
  }
}
