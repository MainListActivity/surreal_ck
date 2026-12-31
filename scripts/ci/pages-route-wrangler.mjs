import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { checkRoutes, logRoutes } from "./pages-route-contract.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const binary = process.env.WRANGLER_BIN ?? execFileSync("bash",
  [join(root, "scripts/ci/resolve-pages-wrangler.sh")], { cwd: root, encoding: "utf8" }).trim();
const scratch = mkdtempSync(join(tmpdir(), "sck-pages-route-"));
const processes = new Set();

function stop(child) {
  if (child.pid && child.exitCode === null) {
    try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

async function serve(directory, site) {
  // 让运行时直接绑定端口。探测后先释放再交给子进程会留出争用窗口。
  let url;
  let output = "";
  const child = spawn(binary, ["pages", "dev", directory,
    "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0", "--no-show-interactive-dev-session"], {
    cwd: scratch,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, CI: "true", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
  });
  processes.add(child);
  // 仅输出已知故障分类，不把工具原始输出、配置或路径发到公共日志。
  let reason = "unknown";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
    if (stream === child.stdout && !url) {
      output = (output + chunk.toString()).slice(-4096);
      const ready = /Ready on http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(?=\s)/u.exec(output);
      if (ready && Number(ready[1]) <= 65535) url = "http://127.0.0.1:" + ready[1];
    }
    if (chunk.toString().includes("Address already in use")) reason = "EADDRINUSE";
    const match = /EADDRINUSE|EACCES|ENOENT|ENOSPC|ERR_RUNTIME_FAILURE|ERR_MODULE_NOT_FOUND|EADDRNOTAVAIL|ECONNRESET|ETIMEDOUT/u.exec(chunk.toString());
    if (match) reason = match[0];
  });
  let launchError = false;
  child.once("error", () => { launchError = true; });
  for (let n = 0; n < 80; n++) {
    if (child.exitCode !== null || child.signalCode || launchError) {
      throw new Error(`Wrangler Pages startup site=${site} exit=${child.exitCode} signal=${child.signalCode} spawnError=${launchError} reason=${reason}`);
    }
    if (!url) { await delay(1000); continue; }
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      return url;
    } catch { await delay(1000); }
  }
  throw new Error(`Wrangler Pages startup timed out site=${site} bound=${Boolean(url)} reason=${reason}`);
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    for (const child of processes) stop(child);
    process.exit(code);
  });
}

try {
  const appDir = resolve(process.argv[2] ?? join(root, "web/dist"));
  const statusDir = resolve(process.argv[3] ?? join(root, "status/dist"));
  const app = await serve(appDir, "app");
  const status = await serve(statusDir, "status");
  const results = await checkRoutes({ app, status });
  logRoutes("local", results);
  assert(results.every(r => r.kind === "ok"), "Built Pages routes violated the HTTP contract");

  // 缺失分包必须返回 404，绝不能回退到 SPA index.html 或携带长期缓存头。
  for (const missingPath of ["/assets/missing-chunk-00000000.js", "/ops/assets/missing-chunk-00000000.js"]) {
    const res = await fetch(new URL(missingPath, app), { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const body = await res.text();
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    assert.equal(res.status, 404, `Expected 404 for ${missingPath}, got ${res.status}`);
    assert.equal(/id=["']app["']/iu.test(body), false, `${missingPath} fell back to SPA HTML`);
    assert.equal(/immutable|max-age=(?:[1-9]\d{2,})/iu.test(cc), false, `${missingPath} must not be long-cached: ${cc}`);
  }

  const broken = join(scratch, "a70e8e58");
  cpSync(appDir, broken, { recursive: true });
  const redirects = join(broken, "_redirects");
  const text = readFileSync(redirects, "utf8");
  // a70e8e58 当天的两条生产规则原样覆盖；其他产物不变。不要模拟 308，
  // 让与上线同版 Wrangler 加载这份产物、通过真实 HTTP 产生它。
  const incidentRules = "/claims/:slug/:token  /claims-start.html  200\n/claims/:slug/:token/  /claims-start.html  200\n";
  const withoutClaims = text.split(/\r?\n/u)
    .filter(line => !/^\s*\/claims\/:slug\/:token\/?\s/u.test(line)).join("\n");
  writeFileSync(redirects, withoutClaims.trimEnd() + "\n" + incidentRules);
  const negative = await checkRoutes({ app: await serve(broken, "negative") });
  logRoutes("a70e8e58-negative", negative);
  assert.deepEqual(negative.filter(r => r.kind !== "ok").map(({ id, kind, reason, status }) =>
    [id, kind, reason, status]), [
    ["claims", "regression", "redirect", 308],
    ["claims-trailing-lang", "regression", "redirect", 308],
  ]);
  console.log("pages_route result=ok actual_wrangler=true incident_fixture_blocked=true");
} finally {
  for (const child of processes) stop(child);
  rmSync(scratch, { recursive: true, force: true });
}
