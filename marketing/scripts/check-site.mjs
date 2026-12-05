// 构建后静态站点检查：站内链接与锚点不得失效，官网关键入口必须存在。
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ENGLISH_HOME_READY, redirectFor } from "../src/edge/routing.ts";
import { helpPaths } from "../src/i18n/help.ts";
import { SITE_ORIGIN } from "../src/i18n/locales.ts";
import { PENDING_MARKER } from "../src/legal/operator.ts";

const ATTRIBUTE = /\s(?:href|src)="([^"]*)"/gu;
const ID = /\sid="([^"]+)"/gu;

export function pageRoute(file) {
  const normalized = file.split(path.sep).join("/");
  if (normalized === "index.html") return "/";
  if (normalized.endsWith("/index.html")) return `/${normalized.slice(0, -"index.html".length)}`;
  return `/${normalized}`;
}

export function collectPage(html) {
  return {
    links: [...html.matchAll(ATTRIBUTE)].map((match) => match[1] ?? ""),
    ids: new Set([...html.matchAll(ID)].map((match) => match[1] ?? "")),
  };
}

/** @param {Map<string, {links: string[], ids: Set<string>}>} pages @param {Set<string>} assets @param {boolean} [englishHomeReady] */
export function findBrokenLinks(pages, assets, englishHomeReady = ENGLISH_HOME_READY) {
  const broken = [];
  for (const [route, page] of pages) {
    // 被边缘跳转走的页面不会对外提供（如英文首页上线前的 /），上线后再检查。
    if (redirectFor(route, "", englishHomeReady)) continue;
    for (const link of page.links) {
      if (!link || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(link)) continue;
      const url = new URL(link, `https://site.invalid${route}`);
      // 边缘 Worker 会跳转的路径按跳转目标检查。
      const redirect = redirectFor(url.pathname, "", englishHomeReady);
      const target = redirect ? redirect.location : url.pathname;
      const hash = decodeURIComponent(url.hash.slice(1));
      const targetPage = pages.get(target) ?? pages.get(target.endsWith("/") ? target : `${target}/`);
      if (!targetPage && !assets.has(target)) {
        broken.push({ route, link, reason: "目标不存在" });
        continue;
      }
      if (hash && !targetPage?.ids.has(hash)) broken.push({ route, link, reason: `缺少锚点 #${hash}` });
    }
  }
  return broken;
}

const REQUIRED = [
  { route: "/zh/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="\/zh\/bankruptcy\/"/u, label: "首页主导航破产专题入口" },
  { route: "/zh/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="#download"/u, label: "首页主导航客户端下载入口" },
  { route: "/zh/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="\/zh\/help\/"/u, label: "中文首页主导航帮助中心入口" },
  { route: "/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="\/help\/"/u, label: "英文首页主导航帮助中心入口" },
  { route: "/zh/", pattern: /id="templates"(?:(?!<\/section>)[\s\S])*href="\/zh\/bankruptcy\/"/u, label: "行业模板区破产专题入口" },
  { route: "/zh/", pattern: /id="templates"(?:(?!<\/section>)[\s\S])*登录后使用/u, label: "模板登录后使用标示" },
  { route: "/zh/", pattern: /id="download"(?:(?!<\/section>)[\s\S])*href="https:\/\/github\.com\/MainListActivity\/surreal_ck\/releases\/tag\/v[^"]+"/u, label: "首页 GitHub Release 下载链接" },
  { route: "/zh/bankruptcy/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="#download"/u, label: "破产专题主导航客户端下载入口" },
  { route: "/zh/bankruptcy/", pattern: /id="download"(?:(?!<\/section>)[\s\S])*SHA256SUMS\.txt/u, label: "破产专题下载区签名校验说明" },
  // Paddle 域名审核要求网站可见价格、服务条款、隐私政策与退款政策。
  { route: "/", pattern: /<footer[\s\S]*href="\/legal\/privacy\/"/u, label: "英文首页页脚隐私政策链接" },
  { route: "/", pattern: /<footer[\s\S]*href="\/legal\/terms\/"/u, label: "英文首页页脚服务条款链接" },
  { route: "/", pattern: /<footer[\s\S]*href="\/legal\/refunds\/"/u, label: "英文首页页脚退款政策链接" },
  { route: "/", pattern: /<footer[\s\S]*href="\/pricing\/"/u, label: "英文首页页脚价格页链接" },
];

/** 自托管字体的真实族名带 Variable 后缀；写旧族名会悄悄退回系统字体。 */
export const LEGACY_FONT_NAMES = [/["']Noto Sans SC["']/u, /["']Noto Serif SC["']/u, /["']Plus Jakarta Sans["']/u];

/** 未经同意不得加载的第三方域名：字体必须自托管，全站不放广告或分析追踪。 */
export const FORBIDDEN_HOSTS = [
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "www.googletagmanager.com",
  "www.google-analytics.com",
  "connect.facebook.net",
  "static.cloudflareinsights.com",
];

/** Pages 高级模式必需的边缘文件。 */
export const REQUIRED_EDGE_FILES = ["/_worker.js", "/_routes.json"];

/**
 * 全站合规与多语言规则。
 * @param {Map<string, string>} html 路由 → HTML
 * @param {Map<string, string>} texts 资源路径 → 文本内容（HTML / CSS / JS）
 * @param {Set<string>} assets 全部产物路径
 */
export function findPolicyProblems(html, texts, assets, englishHomeReady = ENGLISH_HOME_READY) {
  const problems = [];
  if (englishHomeReady) {
    for (const [route, content] of html) {
      if (content.includes(PENDING_MARKER)) problems.push(`${route} 仍有待填写的法律信息（${PENDING_MARKER}），英文站上线前必须补全`);
    }
  }
  for (const [file, content] of texts) {
    if (!file.endsWith(".css") && !file.endsWith(".html")) continue;
    for (const legacy of LEGACY_FONT_NAMES) {
      if (legacy.test(content)) problems.push(`${file} 使用了未加载的字体族名 ${legacy.source}，应使用带 Variable 后缀的族名`);
    }
  }
  for (const [file, content] of texts) {
    for (const host of FORBIDDEN_HOSTS) {
      if (content.includes(host)) problems.push(`${file} 引用了未经同意的第三方域名 ${host}`);
    }
  }
  for (const [route, content] of html) {
    const lang = /<html[^>]*\slang="([^"]+)"/u.exec(content)?.[1];
    if (!lang) problems.push(`${route} 缺少 <html lang>`);
    else if (route.startsWith("/zh/") && lang !== "zh-Hans") problems.push(`${route} 的 lang 应为 zh-Hans，实际为 ${lang}`);
    const noindex = /<meta name="robots" content="noindex"/u.test(content);
    if (!noindex && !/<link rel="canonical" href="https:\/\/www\.maplayer\.top\//u.test(content)) problems.push(`${route} 缺少 canonical`);
  }
  for (const file of REQUIRED_EDGE_FILES) {
    if (!assets.has(file)) problems.push(`缺少边缘文件 ${file}`);
  }
  const worker = texts.get("/_worker.js");
  if (worker !== undefined) {
    for (const name of workerExportNames(worker)) {
      if (name !== "default") problems.push(`_worker.js 导出了 ${name}：Workers 运行时只接受默认导出的处理函数，启动会失败`);
    }
  }
  return problems;
}

/** 列出打包后 ESM 模块的导出名（export { a as b } 取 b；export const/function x 取 x）。 */
export function workerExportNames(code) {
  const names = [];
  for (const clause of code.matchAll(/export\s*\{([^}]*)\}/gu)) {
    for (const item of (clause[1] ?? "").split(",")) {
      const parts = item.trim().split(/\s+as\s+/u);
      const name = (parts[1] ?? parts[0] ?? "").trim();
      if (name) names.push(name);
    }
  }
  for (const declaration of code.matchAll(/export\s+(?:const|let|var|function|class|async\s+function)\s+([A-Za-z_$][\w$]*)/gu)) {
    names.push(declaration[1] ?? "");
  }
  if (/export\s+default\b/u.test(code)) names.push("default");
  return names;
}

async function walk(directory, root = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, root)));
    else files.push(path.relative(root, full));
  }
  return files;
}

export async function checkSite(root) {
  const files = await walk(root);
  const pages = new Map();
  const html = new Map();
  const texts = new Map();
  const assets = new Set();
  for (const file of files) {
    const route = pageRoute(file);
    const asset = `/${file.split(path.sep).join("/")}`;
    assets.add(asset);
    if (!/\.(?:html|css|js|xml)$/u.test(file)) continue;
    const content = await readFile(path.join(root, file), "utf8");
    texts.set(asset, content);
    if (!file.endsWith(".html")) continue;
    pages.set(route, collectPage(content));
    html.set(route, content);
  }
  const problems = findBrokenLinks(pages, assets).map((item) => `${item.route} → ${item.link}：${item.reason}`);
  problems.push(...findPolicyProblems(html, texts, assets));
  for (const rule of REQUIRED) {
    if (!rule.pattern.test(html.get(rule.route) ?? "")) problems.push(`${rule.route} 缺少${rule.label}`);
  }
  const sitemap = texts.get("/sitemap.xml") ?? "";
  for (const route of ENGLISH_HOME_READY ? Object.values(helpPaths) : [helpPaths.zh]) {
    const location = new URL(route, SITE_ORIGIN).href;
    if (!sitemap.includes(`<loc>${location}</loc>`)) problems.push(`/sitemap.xml 缺少${route}`);
  }
  return { pages: pages.size, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../dist/client/", import.meta.url));
  const { pages, problems } = await checkSite(root);
  if (problems.length > 0) {
    console.error(`静态站点检查失败（${problems.length} 项）：\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`静态站点检查通过：${pages} 个页面，站内链接与关键入口完整。`);
}
