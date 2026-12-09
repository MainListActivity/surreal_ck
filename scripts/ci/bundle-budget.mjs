#!/usr/bin/env node
// 包体预算检查（Quality gate 内 checks job 执行）：防止首屏入口与 App chunk 体积回涨。
// 阈值基线：2026-12-09 可变字体 + xlsx 懒加载拆分后、合并当日 main 的 CI 实测值 + 增长余量。
// 注意并行会话持续向 App chunk 加功能——预算以 CI 合并态实测为准，而非本地单分支构建。
// 只测体积与拆分结构，不评视觉/行为。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";

const failures = [];
function check(label, actual, budget, unit = "KiB") {
  const a = (actual / 1024).toFixed(1);
  const b = (budget / 1024).toFixed(1);
  if (actual > budget) {
    failures.push(`${label}: ${a}${unit} 超预算 ${b}${unit}`);
  } else {
    console.log(`ok ${label}: ${a}${unit} / 预算 ${b}${unit}`);
  }
}

const dist = new URL("../../web/dist/", import.meta.url).pathname;
const html = readFileSync(`${dist}index.html`, "utf8");
const refs = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]);
if (refs.length === 0) failures.push("index.html 未引用任何 assets——构建产物异常");

let entryRaw = 0;
let entryGz = 0;
for (const ref of refs) {
  const buf = readFileSync(`${dist}${ref}`);
  entryRaw += buf.length;
  entryGz += gzipSync(buf).length;
  // 首屏入口不得包含 xlsx（SheetJS）库代码——该库必须只出现在懒加载 chunk
  const text = buf.toString("utf8");
  if (text.includes("sheetjs") || text.includes("SheetJS")) {
    failures.push(`首屏入口 ${ref} 包含 xlsx 库——懒加载拆分被破坏`);
  }
}
check("web 首屏入口总量(raw)", entryRaw, 160 * 1024);
check("web 首屏入口总量(gzip)", entryGz, 55 * 1024);

const assets = readdirSync(`${dist}assets`);
const appChunk = assets.find((f) => /^App-.*\.js$/.test(f));
if (!appChunk) {
  failures.push("缺少 App chunk——构建产物异常");
} else {
  check("web App chunk(raw)", statSync(`${dist}assets/${appChunk}`).size, 2350 * 1024);
}

// D49 字体预算：首屏不得引用完整 CJK webfont（Noto Sans SC 已从字体栈移除，正文/表格走系统字体）；
// Serif SC 只保留给标题/品牌位；css2 必须用可变字重轴语法（避免静态实例重复声明）
const fontCssMatch = html.match(/css2\?family=([^"]+)/);
if (!fontCssMatch) {
  failures.push("index.html 缺少字体 css2 引用——字体加载结构异常");
} else {
  const query = decodeURIComponent(fontCssMatch[1]);
  if (query.includes("Noto+Sans+SC") || query.includes("Noto Sans SC")) {
    failures.push("首屏 css2 仍引用 Noto Sans SC——违反 D49（正文 CJK 应走系统字体栈）");
  }
  if (!/wght@\d+\.\.\d+/.test(query)) {
    failures.push("首屏 css2 未使用可变字重轴语法（wght@xx..yy）");
  }
  console.log("ok 首屏 css2 无 Noto Sans SC 且为可变字重语法");
}

// xlsx 必须以独立 chunk 存在（动态 import 生效），否则意味着它被内联进了某个同步 chunk
const xlsxChunk = assets.find((f) => /^xlsx-.*\.js$/.test(f) && !f.includes("worker"));
if (!xlsxChunk) {
  failures.push("缺少独立的 xlsx 懒加载 chunk——动态 import 拆分失效");
} else {
  console.log(`ok xlsx 独立懒加载 chunk 存在: ${xlsxChunk}`);
}


// 营销站入口 chunk 预算（裁决：当前生产实测 +10% 余量）——2026-12-09 zod 膨胀回归（9.9KB→93KB）教训：
// web 入口预算测不出营销站回归，必须单独门禁。基线：BaseLayout raw 12704B / gz 4836B（生产实测）。
const mktDist = new URL("../../marketing/dist/client/", import.meta.url).pathname;
let mktAssets = [];
try {
  mktAssets = readdirSync(`${mktDist}_astro`);
} catch {
  failures.push("marketing dist/client/_astro 不存在——构建产物异常");
}
const mktEntry = mktAssets.find((f) => /^BaseLayout.*\.js$/.test(f));
if (mktAssets.length && !mktEntry) {
  failures.push("缺少营销站 BaseLayout 入口 chunk——构建产物异常");
}
if (mktEntry) {
  const buf = readFileSync(`${mktDist}_astro/${mktEntry}`);
  check("营销站 BaseLayout 入口(raw)", buf.length, 13974);
  check("营销站 BaseLayout 入口(gzip)", gzipSync(buf).length, 5300);
  const text = buf.toString("utf8");
  // zod 等重依赖不得静态进入营销站入口——string literal 指纹在 minify 后存活
  if (text.includes("unrecognized_keys") && text.includes("invalid_type")) {
    failures.push("营销站 BaseLayout 入口包含 zod——重依赖静态引入回归（须走零依赖核心模块或动态 import）");
  } else {
    console.log("ok 营销站入口无 zod 指纹");
  }
}

if (failures.length) {
  console.error("包体预算未通过：");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("包体预算全部通过");
