#!/usr/bin/env node
// 包体预算检查（Quality gate 内 checks job 执行）：防止首屏入口与 App chunk 体积回涨。
// 阈值基线：2026-12-09 可变字体 + xlsx 懒加载拆分后、合并当日 main 的 CI 实测值 + 增长余量。
// 注意并行会话持续向 App chunk 加功能——预算以 CI 合并态实测为准，而非本地单分支构建。
// 只测体积与拆分结构，不评视觉/行为。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import ts from "typescript";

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

// 只统计路由同步依赖，避免把入口拆成多个同步文件绕过预算。
// 解析构建后的 ESM，忽略 Vite 预加载映射、动态 import 和源码中的字符串。
const modules = new Map();
// xlsx-parse-task 可能包含导入对话框等共享逻辑，只有含 SheetJS 指纹的才是库本身。
const xlsxChunk = assets.find((f) => /^xlsx-.*\.js$/.test(f) && !f.includes("worker")
  && /SheetJS|sheetjs/.test(readFileSync(`${dist}assets/${f}`, "utf8")));
function collect(file, seen) {
  if (seen.has(file)) return;
  seen.add(file);
  if (!modules.has(file)) {
    const buf = readFileSync(file);
    const source = ts.createSourceFile(file, buf.toString("utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const imports = [];
    for (const stmt of source.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
      const spec = stmt.moduleSpecifier?.text;
      if (spec?.startsWith(".") && spec.endsWith(".js")) imports.push(resolve(dirname(file), spec));
    }
    modules.set(file, { imports, gzip: gzipSync(buf).length });
  }
  for (const dep of modules.get(file).imports) collect(dep, seen);
}
// 公开申报首包预算：HTML 已有可填写字段。不能靠 Vite 增加阻塞样式、字体或应用预加载。
const claimDocument = readFileSync(resolve(dist, "claims-start.html"));
const claimHtml = claimDocument.toString("utf8");
const redirects = readFileSync(resolve(dist, "_redirects"), "utf8").split(/\r?\n/u)
  .map(line => line.trim().split(/\s+/u));
for (const route of ["/claims/:slug/:token", "/claims/:slug/:token/"]) {
  const rule = redirects.find(([source]) => source === route);
  // Pages clean URL 会另外跳转 .html，令地址栏的邀请路径失效。
  if (rule?.length !== 3 || rule[1] !== "/claims-start" || rule[2] !== "200") {
    failures.push("申报 Pages 规则须 200 重写至无扩展名的 /claims-start：" + route);
  }
}
const claimScripts = [...claimHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/giu)];
const claimLinks = [...claimHtml.matchAll(/<link\b[^>]*\bhref="([^"]+)"[^>]*>/giu)];
const claimSource = claimScripts[0]?.[1];
if (claimScripts.length !== 1 || !claimSource || !/^\/assets\/claims-[\w-]+\.js$/u.test(claimSource)
    || !/\btype="module"/u.test(claimScripts[0][0])) {
  failures.push("申报静态首包只能引用一个非阻塞 module 入口");
}
for (const [tag, ref] of claimLinks) {
  if (ref === "data:," && /\brel="icon"/u.test(tag)) continue;
  if (/^\/assets\/(modulepreload-polyfill|preload-helper)-[\w-]+\.js$/u.test(ref)
      && /\brel="modulepreload"/u.test(tag)) continue;
  failures.push("申报静态首包不允许预拉样式、字体和业务分包");
}
const claimStyles = [...claimHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu)].map(match => match[1]).join("\n");
if (/<(?:img|iframe|video|audio|object|embed)\b/iu.test(claimHtml) || /@import|@font-face|\burl\s*\(/iu.test(claimStyles)
    || !/data-claim-identity="name"/u.test(claimHtml) || !/data-claim-identity="code"/u.test(claimHtml)) {
  failures.push("申报静态首包应仅包含可填写输入，不加载外部媒体或样式");
}
check("申报 HTML (gzip)", gzipSync(claimDocument).length, 3 * 1024);
if (claimSource?.startsWith("/assets/")) {
  const staticModules = new Set();
  collect(resolve(dist, "." + claimSource), staticModules);
  let total = gzipSync(claimDocument).length;
  for (const file of staticModules) {
    if (!/^(claims|modulepreload-polyfill|preload-helper)-[\w-]+\.js$/u.test(basename(file))) {
      failures.push("申报静态首包的同步 JS 不能包含业务分包：" + basename(file));
    }
    total += modules.get(file).gzip;
  }
  check("申报首包 HTML + 同步 JS (gzip)", total, 6 * 1024);
}
const claimHydration = assets.find(name => /^claims-startup-[\w-]+\.js$/u.test(name));
if (!claimHydration) failures.push("缺少申报独立接管入口");
else {
  const portalModules = new Set();
  collect(resolve(dist, "assets", claimHydration), portalModules);
  let total = 0;
  for (const file of portalModules) {
    if (/^(App|EditorScreen|AiDrawer|MeetingScreen|WorkspaceScreen|auth|data-table-runtime|livekit-client|xlsx)-/u.test(basename(file))) {
      failures.push("申报接管不应同步引入工作区、登录、表格、AI 或会议：" + basename(file));
    }
    total += modules.get(file).gzip;
  }
  check("申报接管同步 JS (gzip)", total, 210 * 1024);
}

function checkRoute(route, budgetKiB) {
  const screen = assets.find((f) => f.startsWith(route + "-") && f.endsWith(".js"));
  if (!screen) return failures.push("缺少独立路由分包 " + route);
  if (!appChunk) return;
  const files = new Set();
  for (const chunk of [appChunk, screen]) collect(resolve(dist, "assets", chunk), files);
  let total = 0;
  for (const file of files) {
    total += modules.get(file).gzip;
    if (basename(file) === xlsxChunk || /^(AiDrawer|MeetingScreen|WorkbookDashboardScreen)-/.test(basename(file))) {
      failures.push(route + " 同步引入 " + basename(file));
    }
  }
  check("web App + " + route + " 同步 JS (gzip)", total, budgetKiB * 1024);
}
checkRoute("WorkspaceScreen", 440);
checkRoute("EditorScreen", 480);

// D59：应用本体全面去除 Google Fonts（D49 的 css2 结构条款被 D59 取代并作废）——
// index.html 不得再出现 css2 引用；正文/表格/标题全部走系统字体栈。
if (/css2\?family=/.test(html)) {
  failures.push("index.html 仍引用 Google Fonts css2——违反 D59（应用本体零第三方字体）");
} else {
  console.log("ok 首屏无 Google Fonts css2 引用（D59）");
}

// xlsx 必须以独立 chunk 存在（动态 import 生效），否则意味着它被内联进了某个同步 chunk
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
