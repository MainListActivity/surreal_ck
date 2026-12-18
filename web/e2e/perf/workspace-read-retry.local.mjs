// bun web/e2e/perf/workspace-read-retry.local.mjs
// Offline A/B: no external origin, account, trace, cookie or credential. This
// exercises the shipped request helper in real Chromium, not a real CDN outage.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const src = fileURLToPath(new URL("../../src/lib/workspace-read-request.ts", import.meta.url));
const built = await Bun.build({ entrypoints: [src], target: "browser", format: "esm" });
if (!built.success) throw new Error("browser helper build failed");
const js = await built.outputs[0].text();
const delivered = new Map();
const firstHeaders = new Map();
const server = createServer(async (req, res) => {
  const key = req.url?.slice(1);
  if (key === "module.js") { res.writeHead(200, { "Content-Type": "text/javascript" }); res.end(js); return; }
  if (key === "") { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<!doctype html><title>Local read probe</title>"); return; }
  if (!/^(blocked|received|partial)-(one|retry)-(get|post)$/.test(key ?? "")) { res.writeHead(404).end(); return; }
  let body = "";
  for await (const chunk of req) body += chunk;
  const post = key.endsWith("-post");
  if (req.method !== (post ? "POST" : "GET") || body !== (post ? '{"listOnly":true}' : "")) { res.writeHead(400).end(); return; }
  const n = (delivered.get(key) ?? 0) + 1; delivered.set(key, n);
  if (key.startsWith("received-") && n === 1) return; // edge accepted the first request; no headers
  if (key.startsWith("partial-") && n === 1) {
    // Body partly delivered, then stalled. Leave the socket for the client's abort.
    await new Promise(resolve => setTimeout(resolve, 830));
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.write("synthetic-"); firstHeaders.set(key, 1);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("synthetic-list");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
try {
  const rows = await Promise.all(["blocked", "received", "partial"].flatMap(mode => ["one", "retry"].flatMap(arm => ["get", "post"].map(async wire => {
    const key = mode + "-" + arm + "-" + wire, page = await browser.newPage();
    await page.goto("http://127.0.0.1:" + server.address().port);
    const result = await page.evaluate(async ({key,mode,arm,wire}) => {
      const {workspaceRequest, startupIntent} = await import("/module.js");
      let attempts = 0, sawHeaders = false;
      const observations = [];
      const t = performance.now();
      let result = "";
      try {
        result = await workspaceRequest({
          intent: arm === "one" ? "single-attempt" : wire === "get" ? "list-get" : startupIntent('{"listOnly":true}'),
          current: () => true, observe: () => ({
            headers() { sawHeaders = true; },
            end(reason) { observations.push({ reason, sawHeaders }); },
            finish() { sawHeaders = false; },
          }),
          send: signal => {
            attempts++;
            if (attempts === 1 && mode === "blocked") return new Promise((_,reject) => {
              signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {once:true});
            }); // transport never sends to loopback edge
            return fetch("/" + key, {signal, cache:"no-store", credentials:"omit",
              ...(wire === "post" ? {method:"POST", headers:{"Content-Type":"application/json"}, body:'{"listOnly":true}'} : {})});
          }, read: r => r.text(),
        });
      } catch (e) { result = e.name; }
      return {attempts, elapsedMs: Math.round(performance.now()-t), result, firstEnd: observations[0]};
    }, {key,mode,arm,wire});
    await page.close();
    const row = {mode, arm, wire, ...result, edgeEntries: delivered.get(key) ?? 0};
    assert.equal(row.result, arm === "one" ? "AbortError" : "synthetic-list");
    assert.equal(row.attempts, arm === "one" ? 1 : 2);
    assert.deepEqual(row.firstEnd, { reason: arm === "one" ? "deadline" : "read_retry", sawHeaders: mode === "partial" });
    assert.equal(firstHeaders.has(key), mode === "partial");
    assert.equal(row.edgeEntries, row.attempts - (mode === "blocked" ? 1 : 0));
    return row;
  }))));
  console.log(JSON.stringify(rows));
} finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
