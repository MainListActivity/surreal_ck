// 构建后整理 Pages 产物：静态文件放到 dist/client，并在其中生成高级模式的
// _worker.js（边缘跳转与区域判定）和 _routes.json（静态资源不经过 Worker）。
import { execFileSync } from "node:child_process";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../dist/", import.meta.url);
const client = new URL("./client/", dist);

await mkdir(client, { recursive: true });

for (const entry of await readdir(dist, { withFileTypes: true })) {
  if (entry.name === "client") continue;
  if (entry.name === "server") {
    // 旧版生成的 Worker 从未被 Pages 加载，清理掉避免误解。
    await rm(new URL("server/", dist), { recursive: true, force: true });
    continue;
  }
  await rename(new URL(entry.name, dist), new URL(entry.name, client));
}

execFileSync(
  "bun",
  [
    "build",
    fileURLToPath(new URL("../src/edge/worker.ts", import.meta.url)),
    "--outfile",
    fileURLToPath(new URL("_worker.js", client)),
    "--format",
    "esm",
    "--target",
    "browser",
    "--minify",
  ],
  { stdio: "inherit" },
);

await writeFile(
  new URL("_routes.json", client),
  `${JSON.stringify({ version: 1, include: ["/*"], exclude: ["/_astro/*", "/fonts/*", "/favicon.svg", "/og.png"] }, null, 2)}\n`,
  "utf8",
);
