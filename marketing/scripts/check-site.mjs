// 构建后静态站点检查：站内链接与锚点不得失效，官网关键入口必须存在。
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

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

/** @param {Map<string, {links: string[], ids: Set<string>}>} pages @param {Set<string>} assets */
export function findBrokenLinks(pages, assets) {
  const broken = [];
  for (const [route, page] of pages) {
    for (const link of page.links) {
      if (!link || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(link)) continue;
      const url = new URL(link, `https://site.invalid${route}`);
      const target = url.pathname;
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
  { route: "/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="\/bankruptcy\/"/u, label: "首页主导航破产专题入口" },
  { route: "/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="#download"/u, label: "首页主导航客户端下载入口" },
  { route: "/", pattern: /id="templates"(?:(?!<\/section>)[\s\S])*href="\/bankruptcy\/"/u, label: "行业模板区破产专题入口" },
  { route: "/", pattern: /id="templates"(?:(?!<\/section>)[\s\S])*登录后使用/u, label: "模板登录后使用标示" },
  { route: "/", pattern: /id="download"(?:(?!<\/section>)[\s\S])*href="https:\/\/github\.com\/MainListActivity\/surreal_ck\/releases\/tag\/v[^"]+"/u, label: "首页 GitHub Release 下载链接" },
  { route: "/bankruptcy/", pattern: /<nav class="desktop-nav"[^>]*>(?:(?!<\/nav>)[\s\S])*href="#download"/u, label: "破产专题主导航客户端下载入口" },
  { route: "/bankruptcy/", pattern: /id="download"(?:(?!<\/section>)[\s\S])*SHA256SUMS\.txt/u, label: "破产专题下载区签名校验说明" },
];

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
  const assets = new Set();
  for (const file of files) {
    const route = pageRoute(file);
    assets.add(`/${file.split(path.sep).join("/")}`);
    if (!file.endsWith(".html")) continue;
    const content = await readFile(path.join(root, file), "utf8");
    pages.set(route, collectPage(content));
    html.set(route, content);
  }
  const problems = findBrokenLinks(pages, assets).map((item) => `${item.route} → ${item.link}：${item.reason}`);
  for (const rule of REQUIRED) {
    if (!rule.pattern.test(html.get(rule.route) ?? "")) problems.push(`${rule.route} 缺少${rule.label}`);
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
