import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const [address, mode] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/u.test(address) || !["blocked", "headers", "body", "unknown", "missing"].includes(mode)) {
  throw new Error("requires an isolated loopback fixture");
}
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
try {
  const page = await browser.newPage();
  await page.goto(address, { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(async mode => {
    const { requestWorkspaceSelectionReceipt, workspaceSelectionDeadline } = await import("/transport.js");
    let attempts = 0;
    const begin = performance.now();
    const outcome = await requestWorkspaceSelectionReceipt({
      kind: mode === "headers" ? "startup" : "switch", slug: "w5proof", token: globalThis.syntheticOriginal,
      current: () => true, remaining: workspaceSelectionDeadline(begin),
      fetcher: (path, init) => {
        if (init?.method === "POST" && ++attempts === 1 && mode === "blocked") {
          return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("Isolated", "AbortError")), { once: true }));
        }
        return fetch(path, init);
      },
      async decode(response) {
        if (!response.ok) return { accepted: false, retryMessage: "结果暂时无法确认，请重试。" };
        const value = await response.json();
        return { accepted: Boolean(value.accessToken ?? value.ticket?.accessToken), retryMessage: "" };
      },
    });
    const result = outcome.available
      ? outcome.value
      : { accepted: false, retryMessage: "隔离测试不允许走旧路径" };
    document.querySelector("output").textContent = result.retryMessage || (result.accepted ? "完成" : "未完成");
    return {
      accepted: result.accepted, attempts, ms: Math.round(performance.now() - begin),
      message: document.querySelector("output").textContent,
    };
  }, mode);
  if (mode === "unknown" || mode === "missing") {
    assert.equal(result.accepted, false);
    assert.equal(result.attempts, 1);
    assert.equal(result.message, "结果暂时无法确认，请重试。");
  } else {
    assert.equal(result.accepted, true);
    assert.equal(result.attempts, 2);
    assert.ok(result.ms >= 4_950 && result.ms < 8_500, "each real browser delay is bounded");
  }
  console.log(JSON.stringify({ mode, ...result }));
} finally {
  await browser.close();
}
