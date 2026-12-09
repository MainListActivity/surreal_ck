// 构建后处理：对 zh 页面做「每页 × 分片 × 按家族归属」的字体子集。
// 背景：全站 unicode-range 分片子集仍让首页下载大量本站他页/他家族字形（生产实测
// /zh/ 字体传输 648KiB）。这里用真实渲染的 computed font-family 精确归属每个字符，
// 每页只保留本页实际渲染的字形；视觉零变化（同一字体文件二次裁剪，回退链兜底未覆盖字符）。
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import subsetFont from "subset-font";

const require = createRequire(import.meta.url);
const marketingRoot = fileURLToPath(new URL("..", import.meta.url));
const distRoot = path.join(marketingRoot, "dist", "client");


function unicodeRangeForText(text) {
  const codepoints = [...new Set([...text].map((c) => c.codePointAt(0)))].sort((a, b) => a - b);
  const parts = [];
  let start = null;
  let previous = null;
  const flush = () => {
    if (start === null) return;
    parts.push(start === previous
      ? `U+${start.toString(16).toUpperCase()}`
      : `U+${start.toString(16).toUpperCase()}-${previous.toString(16).toUpperCase()}`);
  };
  for (const cp of codepoints) {
    if (start === null || cp !== previous + 1) {
      flush();
      start = cp;
    }
    previous = cp;
  }
  flush();
  return parts.join(",");
}

function parseUnicodeRange(value) {
  return value.split(",").map((part) => {
    const token = part.trim().replace(/^U\+/iu, "");
    const [rawStart, rawEnd] = token.split("-", 2);
    const start = Number.parseInt(rawStart, 16);
    const end = rawEnd ? Number.parseInt(rawEnd, 16) : start;
    return [start, end];
  }).filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e));
}

function parseFontCss(css, cssDir) {
  return [...css.matchAll(/@font-face\s*\{([^}]+)\}/gu)].map((match) => {
    const block = match[1];
    const grab = (name) => block.match(new RegExp(`${name}\\s*:\\s*([^;}]+)`, "u"))?.[1]?.trim() ?? null;
    const src = grab("src")?.match(/url\((['"]?)([^'")]+\.woff2)\1\)/u)?.[2];
    const range = grab("unicode-range");
    if (!src || !range) return null;
    return {
      family: grab("font-family")?.replaceAll("'", "") ?? "",
      weight: grab("font-weight") ?? "400",
      style: grab("font-style") ?? "normal",
      format: src.includes("variations") || grab("src")?.includes("woff2-variations") ? "woff2-variations" : "woff2",
      sourcePath: path.resolve(cssDir, src),
      sourceName: path.basename(src, ".woff2"),
      unicodeRange: range,
      ranges: parseUnicodeRange(range),
    };
  }).filter(Boolean);
}

async function collectPages(dir, prefix = "") {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await collectPages(full, rel));
    else if (entry.name.endsWith(".html")) out.push(rel);
  }
  return out;
}

function serveStatic(root) {
  const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      const file = path.join(root, p);
      if (!file.startsWith(root)) throw new Error("bad path");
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

async function attributeSample(page) {
  return page.evaluate(() => {

    const serifCjk = new Set();
    const sansCjk = new Set();
    const serifLatin = new Set();
    const sansLatin = new Set();
    const crit = { serifCjk: new Set(), sansCjk: new Set(), serifLatin: new Set(), sansLatin: new Set() };
    const viewportH = window.innerHeight;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el) continue;
      const ff = getComputedStyle(el).fontFamily.toLowerCase();
      const isSerif = ff.includes("spectral") || ff.includes("serif sc");
      // 首屏关键性：元素与初始视口相交（构建期用移动视口渲染，见下方 viewport 设置）
      const rect = el.getBoundingClientRect();
      const inViewport = rect.bottom > 0 && rect.top < viewportH && rect.width > 0 && rect.height > 0;
      for (const ch of node.textContent) {
        const cp = ch.codePointAt(0);
        if (cp < 0x20) continue;
        // 全角形式与表意文字走 CJK 字体；其余（含通用标点）优先拉丁字体——
        // 与链式回退一致：拉丁字体在前。误分字符由回退链兜底，不影响视觉。
        const cjkish = cp >= 0x2e80 || (cp >= 0xff00 && cp <= 0xffef);
        if (isSerif) (cjkish ? serifCjk : serifLatin).add(ch);
        else (cjkish ? sansCjk : sansLatin).add(ch);
        if (inViewport) {
          if (isSerif) (cjkish ? crit.serifCjk : crit.serifLatin).add(ch);
          else (cjkish ? crit.sansCjk : crit.sansLatin).add(ch);
        }
      }
    }
    return {
      serifCjk: [...serifCjk].join(""),
      sansCjk: [...sansCjk].join(""),
      serifLatin: [...serifLatin].join(""),
      sansLatin: [...sansLatin].join(""),
      critSerifCjk: [...crit.serifCjk].join(""),
      critSansCjk: [...crit.sansCjk].join(""),
      critSerifLatin: [...crit.serifLatin].join(""),
      critSansLatin: [...crit.sansLatin].join(""),
    };
  });
}

async function attributeChars(page, url) {
  await page.goto(url, { waitUntil: "networkidle" });
  // 动画渐进内容（产品演示打字/数字滚动等）单帧采不全：4s 内采样 5 次取并集。
  const keys = ["serifCjk", "sansCjk", "serifLatin", "sansLatin", "critSerifCjk", "critSansCjk", "critSerifLatin", "critSansLatin"];
  const merged = Object.fromEntries(keys.map((k) => [k, new Set()]));
  for (let i = 0; i < 5; i++) {
    const sample = await attributeSample(page);
    for (const k of keys) for (const ch of sample[k] ?? "") merged[k].add(ch);
    if (i < 4) await new Promise((r) => setTimeout(r, 800));
  }
  return Object.fromEntries(keys.map((k) => [k, [...merged[k]].join("")]));
}

export async function subsetPages() {
  const fontsDir = path.join(distRoot, "fonts");
  const cssEntry = (await readdir(fontsDir)).find((f) => /^marketing-fonts\.[0-9a-f]{12}\.css$/u.test(f));
  if (!cssEntry) throw new Error("marketing-fonts css 未找到");
  const globalCss = await readFile(path.join(fontsDir, cssEntry), "utf8");
  const faces = parseFontCss(globalCss, fontsDir);
  if (!faces.length) throw new Error("CJK shard 未找到");

  const htmlPages = (await collectPages(distRoot)).filter((p) => p.startsWith("zh/") || p === "zh.html");
  const { server, port } = await serveStatic(distRoot);
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const summary = [];
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    for (const rel of htmlPages) {
      const route = `/${rel.replace(/index\.html$/u, "").replace(/\.html$/u, "")}`;
      let attribution;
      try {
        // 关键性取移动+桌面视口并集：桌面首屏更宽更高，漏判会让桌面用户首屏落到 rest（懒加载）字体。
        attribution = await attributeChars(page, `http://127.0.0.1:${port}${route}`);
        await page.setViewportSize({ width: 1280, height: 900 });
        const desktop = await attributeChars(page, `http://127.0.0.1:${port}${route}`);
        await page.setViewportSize({ width: 390, height: 844 });
        for (const key of ["critSerifCjk", "critSansCjk", "critSerifLatin", "critSansLatin"]) {
          attribution[key] += desktop[key];
        }
      } catch (error) {
        console.warn(`subset-pages: ${rel} 渲染失败，跳过（回退全站分片）: ${String(error).slice(0, 120)}`);
        continue;
      }
      const pageId = rel.replace(/\.html$/u, "").replace(/\/index$/u, "").replaceAll("/", "-") || "zh-root";
      const critBlocks = [];
      const restBlocks = [];
      const preload = [];
      let totalOut = 0;
      for (const face of faces) {
        const isSerif = face.family.includes("Serif") || face.family.includes("Spectral");
        const isLatinFace = face.family.includes("Spectral") || face.family.includes("Jakarta");
        const chars = isLatinFace
          ? (isSerif ? attribution.serifLatin : attribution.sansLatin)
          : (isSerif ? attribution.serifCjk : attribution.sansCjk);
        const inRange = [...chars].filter((ch) => {
          const cp = ch.codePointAt(0);
          return face.ranges.some(([s, e]) => cp >= s && cp <= e);
        }).join("");
        if (!inRange) continue;
        const critChars = isLatinFace
          ? (isSerif ? attribution.critSerifLatin : attribution.critSansLatin)
          : (isSerif ? attribution.critSerifCjk : attribution.critSansCjk);
        const critSet = new Set([...critChars]);
        // 实验 C：分片内按首屏关键性再拆 critical/rest 两个文件——
        // critical 小文件 preload（字形少、完成早），rest 按需加载。
        // 两文件同 family 不同 unicode-range，浏览器按字符精确选择，视觉不变。
        const critCharsInShard = [...inRange].filter((ch) => critSet.has(ch)).join("");
        const restCharsInShard = [...inRange].filter((ch) => !critSet.has(ch)).join("");
        const shortFamily = face.family.includes("Spectral") ? "Spectral-Page" : face.family.includes("Jakarta") ? "PJS-Page" : isSerif ? "SerSC-Page" : "NSSC-Page";
        const input = await readFile(face.sourcePath);
        const dir = path.join(fontsDir, "pages");
        await mkdir(dir, { recursive: true });
        const subsets = [];
        if (critCharsInShard) subsets.push({ chars: critCharsInShard, tag: "crit", critical: true });
        if (restCharsInShard) subsets.push({ chars: restCharsInShard, tag: "rest", critical: false });
        if (!restCharsInShard && !critCharsInShard) continue;
        // 若整片全是 critical 或全是 rest，退化为单文件（沿用原文件名风格）
        const single = subsets.length === 1;
        for (const part of subsets) {
          const output = await subsetFont(input, part.chars, {
            targetFormat: "woff2",
            ...(face.family.includes("Variable") ? { variationAxes: { wght: { min: 400, max: 700 } } } : {}),
          });
          const hash = createHash("sha256").update(output).digest("hex").slice(0, 12);
          const fileName = single
            ? `${pageId}.${face.sourceName}.${hash}.woff2`
            : `${pageId}.${face.sourceName}.${part.tag}.${hash}.woff2`;
          await writeFile(path.join(dir, fileName), output);
          totalOut += output.byteLength;
          if (part.critical) preload.push(`/fonts/pages/${fileName}`);
          (part.critical ? critBlocks : restBlocks).push(`@font-face{font-family:'${shortFamily}';font-style:${face.style};font-display:swap;font-weight:${face.family.includes("Variable") ? "400 700" : (face.weight ?? "400")};src:url(/fonts/pages/${fileName}) format('${face.format}');unicode-range:${unicodeRangeForText(part.chars)}}`);
        }
      }
      if (!critBlocks.length && !restBlocks.length) continue;
      // 单 css 声明全部 crit+rest 字体：font 文件本身是按需加载的（布局触发），
      // 折叠下方在 content-visibility 下不布局即不下载——无需懒注入（懒注入会
      // 触发回退链双重下载，已证伪）。var 覆盖：page 子集优先，全站分片兜底。
      const blocks = [...critBlocks, ...restBlocks];
      blocks.push(`:root{--font-serif:"Spectral-Page","Spectral","SerSC-Page","Noto Serif SC Variable",serif;--font-sans:"PJS-Page","Plus Jakarta Sans Variable","NSSC-Page","Noto Sans SC Variable",system-ui,-apple-system,"Segoe UI",sans-serif}`);
      const cssText = `${blocks.join("\n")}\n`;
      const cssHash = createHash("sha256").update(cssText).digest("hex").slice(0, 12);
      const critCssName = `page-fonts.${pageId}.${cssHash}.css`;
      await writeFile(path.join(fontsDir, "pages", critCssName), cssText, "utf8");

      // 改 HTML：在原字体 css 后插入页面 css 与关键子集 preload
      const htmlPath = path.join(distRoot, rel);
      const html = await readFile(htmlPath, "utf8");
      // 必须放在 </head> 前最后：:root 变量覆盖依赖层叠顺序（global.css 的 :root
      // 定义在 BaseLayout css 中，文档顺序晚于营销字体 css），同名自定义属性后定义者胜。
      const headEnd = html.indexOf("</head>");
      if (headEnd === -1) {
        console.warn(`subset-pages: ${rel} 未找到 </head>，跳过注入`);
        continue;
      }
      const preloadTags = preload.map((u) => `    <link rel="preload" href="${u}" as="font" type="font/woff2" crossorigin>`).join("\n");
      const inject = `    <link rel="stylesheet" href="/fonts/pages/${critCssName}">\n${preloadTags}\n  `;
      await writeFile(htmlPath, html.slice(0, headEnd) + inject + html.slice(headEnd), "utf8");
      summary.push({ page: rel, files: preload.length, bytes: totalOut });
    }
  } finally {
    await browser.close();
    server.close();
  }
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const summary = await subsetPages();
  for (const s of summary) {
    console.log(`subset-pages: ${s.page}: ${s.files} files ${(s.bytes / 1024).toFixed(1)} KiB`);
  }
}
