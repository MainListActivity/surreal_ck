import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const hosts = Object.freeze(["surreal-ck-status.pages.dev", "status.maplayer.top"]);
const assets = Object.freeze([
  {path:"/", local:"index.html", type:"text/html"},
  {path:"/style.css", local:"style.css", type:"text/css"},
]);

export const hash = bytes => createHash("sha256").update(bytes).digest("hex");
export async function expected() {
  return Promise.all(assets.map(async asset => {
    const bytes = await readFile(new URL("dist/" + asset.local, import.meta.url));
    assert(bytes.length > 0 && bytes.length <= 512 * 1024);
    return { ...asset, bytes:bytes.length, sha:hash(bytes) };
  }));
}

async function sample(host, asset, fetchImpl) {
  const at = () => new Date().toISOString();
  const result = (kind, http, sha) => ({ utc:at(), host, path:asset.path, kind, http, ...(sha && { sha256:sha }) });
  let body;
  try {
    const response = await fetchImpl("https://" + host + asset.path, {
      redirect:"manual", cache:"no-store", signal:AbortSignal.timeout(7500),
      headers: { "Cache-Control":"no-cache", "User-Agent":"sck-public-status-readback/1" },
    });
    body = response.body;
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (response.status !== 200 || response.headers.has("location") || type !== asset.type || !body)
      return result("unexpected_response", response.status);
    const digest = createHash("sha256");
    let n = 0;
    for await (const chunk of body) {
      n += chunk.length;
      if (n > asset.bytes) return result("different_bytes", response.status);
      digest.update(chunk);
    }
    const sha = digest.digest("hex");
    return result(n === asset.bytes && sha === asset.sha ? "matched" : "different_bytes", response.status, sha);
  } catch {
    return result("unavailable", null);
  } finally {
    if (body && !body.locked) await body.cancel().catch(() => {});
  }
}

export async function verify({ expectedAssets, fetchImpl = fetch, delay = sleep, attempts = 12, report = console.log }) {
  for (let n = 0; n < attempts; n++) {
    const rows = await Promise.all(hosts.flatMap(host => expectedAssets.map(a => sample(host,a,fetchImpl))));
    for (const row of rows) report(JSON.stringify({ attempt:n+1, ...row }));
    if (rows.every(x => x.kind === "matched")) return rows;
    if (n+1 < attempts) await delay(3000);
  }
  throw new Error("两域未同时返回本次构建的 HTML 和 CSS；请核对状态页项目，不要回滚业务服务。");
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await verify({ expectedAssets: await expected() });
