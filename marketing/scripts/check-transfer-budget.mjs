// 传输体积预算门禁：渲染 zh 首页，统计其全部资源传输估算（文本按 brotli 压缩、
// 字体/图片按原始体积），超预算即失败。对构建产物跑，不依赖生产。
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { brotliCompressSync, constants } from "node:zlib";

const require = createRequire(import.meta.url);
const marketingRoot = fileURLToPath(new URL("..", import.meta.url));
const distRoot = path.join(marketingRoot, "dist", "client");

const BUDGETS = {
  "/zh/": 350 * 1024,
  "/zh/pricing/": 350 * 1024,
};

const COMPRESSIBLE = new Set([".html", ".css", ".js", ".svg", ".json", ".xml", ".txt"]);

function serveStatic(root) {
  const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".ico": "image/x-icon" };
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      const file = path.join(root, p);
      const data = await readFile(file);
      res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function measure(page, url) {
  const seen = new Map();
  page.on("response", async (res) => {
    try {
      const u = new URL(res.url());
      if (u.origin !== `http://127.0.0.1:${port}` && !u.host.endsWith("maplayer.top")) return;
      const body = await res.body().catch(() => null);
      if (!body) return;
      const ext = path.extname(u.pathname) || ".html";
      const size = COMPRESSIBLE.has(ext)
        ? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength
        : body.byteLength;
      seen.set(res.url(), size);
    } catch { /* ignore */ }
  });
  await page.goto(url, { waitUntil: "networkidle" });
  // 滚动到底部触发懒加载字体/资源全量发现
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(1200);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(400);
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

let port;
const { chromium } = require("playwright");
const { server, port: p } = await serveStatic(distRoot);
port = p;
const browser = await chromium.launch();
let failed = false;
try {
  for (const [route, budget] of Object.entries(BUDGETS)) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const total = await measure(page, `http://127.0.0.1:${port}${route}`);
    await page.close();
    const ok = total <= budget;
    if (!ok) failed = true;
    console.log(`transfer-budget: ${route} ${(total / 1024).toFixed(1)}KiB / ${(budget / 1024).toFixed(0)}KiB ${ok ? "ok" : "EXCEEDED"}`);
  }
} finally {
  await browser.close();
  server.close();
}
if (failed) {
  console.error("transfer-budget: 超出预算");
  process.exit(1);
}
console.log("transfer-budget: 全部达标");
