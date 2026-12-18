// 生产兼容日期下的 workerd 实证测试：真实 workerd 二进制 + compatibilityDate 2025-01-01。
//
// 背景：workerd 的部分 Web API 按兼容日期门控——compat date 早于引入日期时调用直接抛
// TypeError（例如 fetch redirect:"error" 需要 fetch_redirect_error 标志或更晚日期）。
// Node/Bun 下的单测测不出这类故障。本测试在真实 workerd 里以生产兼容日期启动两个
// 生产 Worker 的打包产物，证明：模块求值不抛错、关键请求路径不抛错、所用 API 形态
// 在该日期下全部可用；redirect:"error" 作为对照必须抛错（证明测试敏感）。
//
// 运行：node --test cloudflare/compat-runtime.test.mjs

import assert from "node:assert/strict";
import { forwardCancelFixture } from "./workspace-forward-cancel.test.mjs";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 以 plain script 运行（node cloudflare/compat-runtime.test.mjs）：
// 不用 node:test——子进程生命周期与其 runner 交互不可靠（workerd 不随 runner 退出）。
// 失败即 throw，退出码非零；CI 直接按退出码判定。

const REPO = new URL("..", import.meta.url).pathname;
const COMPAT_DATE = "2025-01-01"; // 与 wrangler.jsonc / wrangler.probe.template.jsonc 的生产值一致
const PORT_BASE = 20000 + (process.pid % 20000);
const APIS_PORT = PORT_BASE;
const SHAPE_PORT = PORT_BASE + 1;
const EDGE_PORT = PORT_BASE + 2;
const PROBE_PORT = PORT_BASE + 3;
const STUB_PORT = PORT_BASE + 4;

function bundle(entry, outfile) {
  const result = spawnSync(
    join(REPO, "node_modules/.bin/esbuild"),
    [entry, "--bundle", "--format=esm", `--outfile=${outfile}`],
    { cwd: REPO, encoding: "utf-8" },
  );
  assert.equal(result.status, 0, `esbuild ${entry}: ${result.stderr}`);
}

// API 形态探针：在 workerd 内逐个调用生产代码用到的 API 形态，回报 ok/抛错原文。
// redirect:"error" 是对照——该日期下必须抛 TypeError，否则说明门控不存在、测试无意义。
const SHAPE_PROBE = `
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = url.searchParams.get("target") || "http://127.0.0.1:${STUB_PORT}/";
    const mode = url.searchParams.get("mode") || "manual";
    try {
      const r = await fetch(target, { redirect: mode, signal: AbortSignal.timeout(5000) });
      await r.text();
      return Response.json({ ok: true, status: r.status });
    } catch (e) {
      return Response.json({ ok: false, error: String(e) });
    }
  }
}`.replaceAll("${STUB_PORT}", String(STUB_PORT));

const API_PROBE = `
export default {
  async fetch() {
    const out = {};
    out.websocketCtor = typeof WebSocket;
    out.randomUUID = typeof crypto.randomUUID;
    out.abortSignalTimeout = typeof AbortSignal.timeout;
    out.responseJson = typeof Response.json;
    try { await crypto.subtle.digest("SHA-256", new TextEncoder().encode("x")); out.subtleDigest = "ok"; }
    catch (e) { out.subtleDigest = String(e); }
    try { Response.redirect("http://x/", 302); out.responseRedirect = "ok"; }
    catch (e) { out.responseRedirect = String(e); }
    return Response.json(out);
  }
}`;

// 本地 origin 存根：edge 代理的上游。
const ORIGIN_STUB = `
export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/__surreal_ck_hono/api/session/startup-workspace") {
      await request.text();
      return Response.json({ ran: request.method === "POST", bypass: request.headers.get("cache-control") === "no-cache" },
        { headers: { "Cache-Control": "public, max-age=600" } });
    }
    return new Response("stub-origin-ok", { status: 200, headers: { "content-type": "text/plain" } });
  }
}`;

function capnp(workers, sockets) {
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
${workers.join("\n")}
    ( name = "internet",
      network = ( allow = [ "public", "private", "local" ] ),
    ),
  ],
  sockets = [
${sockets.join(",\n")}
  ],
);
`;
}

function workerEntry(name, file, bindings = "") {
  return `    ( name = "${name}",
      worker = (
        modules = [ ( name = "${file}", esModule = embed "${file}" ) ],
        compatibilityDate = "${COMPAT_DATE}",
        bindings = [${bindings}],
      ),
    ),`;
}

async function waitReady(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
      if (r) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`workerd :${port} 未就绪`);
}

const results = [];
async function t_test(name, fn) {
  try {
    await fn();
    results.push(["ok", name]);
    console.log("ok -", name);
  } catch (error) {
    results.push(["not ok", name]);
    console.error("not ok -", name, "\n  ", String(error).slice(0, 300));
  }
}
const t = { test: t_test, after: (fn) => { cleanupHooks.push(fn); } };
const cleanupHooks = [];

async function main() {
  const dir = join(tmpdir(), `compat-test-${process.pid}`);
  mkdirSync(dir, { recursive: true });

  bundle("cloudflare/edge-proxy.ts", join(dir, "edge-proxy.js"));
  bundle("cloudflare/probe-worker.ts", join(dir, "probe-worker.js"));
  writeFileSync(join(dir, "shape-probe.js"), SHAPE_PROBE);
  writeFileSync(join(dir, "api-probe.js"), API_PROBE);
  writeFileSync(join(dir, "origin-stub.js"), ORIGIN_STUB);

  const config = capnp(
    [
      workerEntry("shape", "shape-probe.js"),
      workerEntry("apis", "api-probe.js"),
      workerEntry("origin-stub", "origin-stub.js"),
      workerEntry(
        "edge",
        "edge-proxy.js",
        [
          `( name = "ORIGIN_BASE_URL", text = "http://127.0.0.1:${STUB_PORT}" )`,
          `( name = "EDGE_PROXY_SECRET", text = "test-secret" )`,
          `( name = "TRIAL_REQUEST_ORIGIN", text = "https://www.invalid" )`,
        ].join(",\n          "),
      ),
      workerEntry("probe", "probe-worker.js"),
    ],
    [
      `( name = "s-shape", address = "127.0.0.1:${SHAPE_PORT}", http = (), service = "shape" )`,
      `( name = "s-apis", address = "127.0.0.1:${APIS_PORT}", http = (), service = "apis" )`,
      `( name = "s-stub", address = "127.0.0.1:${STUB_PORT}", http = (), service = "origin-stub" )`,
      `( name = "s-edge", address = "127.0.0.1:${EDGE_PORT}", http = (), service = "edge" )`,
      `( name = "s-probe", address = "127.0.0.1:${PROBE_PORT}", http = (), service = "probe" )`,
    ],
  );
  writeFileSync(join(dir, "config.capnp"), config);

  const workerd = spawn(join(REPO, "node_modules/.bin/workerd"), ["serve", join(dir, "config.capnp")], {
    cwd: dir,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let workerdLog = "";
  workerd.stderr.on("data", d => { workerdLog += d; });
  t.after(() => { workerd.kill("SIGKILL"); });

  await waitReady(SHAPE_PORT);

  await t.test("对照：redirect:error 在该日期下必须抛 TypeError（门控存在，测试敏感）", async () => {
    const r = await fetch(`http://127.0.0.1:${SHAPE_PORT}/?mode=error`);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /TypeError.*fetch_redirect_error/);
  });

  await t.test("redirect:manual + AbortSignal.timeout 的 fetch 形态可用", async () => {
    const r = await fetch(`http://127.0.0.1:${SHAPE_PORT}/?mode=manual`);
    const body = await r.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.status, 200);
  });

  await t.test("生产代码用到的全部运行时 API 在该日期下可用", async () => {
    const r = await fetch(`http://127.0.0.1:${APIS_PORT}/`);
    const body = await r.json();
    assert.equal(body.websocketCtor, "function");
    assert.equal(body.randomUUID, "function");
    assert.equal(body.abortSignalTimeout, "function");
    assert.equal(body.responseJson, "function");
    assert.equal(body.subtleDigest, "ok");
    assert.equal(body.responseRedirect, "ok");
  });

  await t.test("edge-proxy 打包产物在 workerd 求值并代理到上游", async () => {
    // 非公开入口路径：直透传，走 redirect:"manual" 的代理 fetch + 安全头管线
    const r = await fetch(`http://127.0.0.1:${EDGE_PORT}/api/app-health`, {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    assert.equal(r.status, 200, `status ${r.status}；workerd: ${workerdLog.slice(-400)}`);
    assert.equal(await r.text(), "stub-origin-ok");
  });

  await t.test("启动换票 POST 在生产兼容日期显式不走缓存，客户端也不可缓存", async () => {
    const r = await fetch(`http://127.0.0.1:${EDGE_PORT}/api/session/startup-workspace`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer isolated-fixture" },
      body: "{}",
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await r.json(), { ran: true, bypass: true });
  });

  await t.test("edge-proxy RUM beacon 路径不抛错（无 D1 绑定时按设计降级 204）", async () => {
    const r = await fetch(`http://127.0.0.1:${EDGE_PORT}/api/rum`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bogus: true }),
    });
    // 无 RUM_D1 绑定时 handleRumBeacon 提前 204 降级返回——证明该路径在 workerd 内
    // 求值、分发、JSON 处理全程不抛错（5xx 才算失败）。
    assert.ok(r.status < 500, `status ${r.status}`);
  });

  await t.test("真实 workerd：客户端中止流式 POST 后、上游无响应头时，后台仍可写入两个早期阶段", () =>
    forwardCancelFixture({ dir, root: REPO, capnp, spawn, waitReady, compatDate: COMPAT_DATE }));

  await t.test("probe-worker 打包产物在 workerd 求值，fetch 分发不抛错", async () => {
    const r = await fetch(`http://127.0.0.1:${PROBE_PORT}/probe-drill`, { method: "POST" });
    assert.equal(r.status, 403); // 未授权快路径：模块求值 + 分发可用即证明
  });
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  console.error("harness error:", error);
  exitCode = 1;
} finally {
  for (const fn of cleanupHooks) {
    try { fn(); } catch { /* 清理失败不影响判定 */ }
  }
}
if (results.some(([state]) => state !== "ok")) exitCode = 1;
console.log(`${results.filter(([s]) => s === "ok").length}/${results.length} ok`);
process.exit(exitCode);
