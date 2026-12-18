// Test-only transport for the local dual-store proof. No production URL, account, or ticket.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const [url, mode] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(url) || !["blocked", "headers", "body"].includes(mode)) {
  throw new Error("only the disposable loopback fixture is allowed");
}
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(async mode => {
    const { workspaceRequest } = await import("/transport.js");
    const requestId = crypto.randomUUID();
    let sawHeaders = false, attempts = 0;
    const events = [];
    const begin = performance.now();
    const outcome = await workspaceRequest({
      // The checked-in production helper still rejects write intents. This
      // isolated loopback caller selects its existing timing policy only
      // after the separate real-store fixture has negotiated its test proof.
      intent: "startup-read", current: () => true, observe: () => ({
        headers() { sawHeaders = true; },
        end(reason) { events.push({ reason, sawHeaders }); },
        finish() { sawHeaders = false; },
      }),
      send: (signal) => {
        if (++attempts === 1 && mode === "blocked") return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("before send", "AbortError")), { once: true });
        });
        return fetch("/attempt", {
          method: "POST", signal, cache: "no-store", credentials: "omit",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
        });
      },
      async read(r) {
        if (!r.ok) throw new Error("fixture selection refused");
        const value = await r.json();
        return value.selected === true;
      },
    });
    return { succeeded: outcome, attempts, ms: Math.round(performance.now() - begin), events };
  }, mode);
  assert.equal(result.succeeded, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.events, [{ reason: "read_retry", sawHeaders: mode === "body" }]);
  assert.ok(result.ms >= 4_950 && result.ms < 8_500, "weak-network synthetic adjustment is bounded");
  console.log(JSON.stringify({ mode, ...result }));
} finally {
  await browser.close();
}
