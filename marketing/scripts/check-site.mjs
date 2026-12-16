import { pricingParityGate } from "./pricing-parity.mjs";
import { legalGate } from "./legal-gate.mjs";
// 构建后静态站点检查：站内链接与锚点不得失效，官网关键入口必须存在。
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parse } from "parse5";
import { ENGLISH_HOME_READY, redirectFor } from "../src/edge/routing.ts";
import { MARKETING_CSP_REPORT_ONLY_DIRECTIVES } from "../src/edge/security-policy.ts";
import { SITE_ORIGIN, htmlLang } from "../src/i18n/locales.ts";
import { PENDING_MARKER } from "../src/legal/operator.ts";
import { privateCloud, hosted } from "../src/i18n/price-display.ts";
import { helpFaq } from "../src/i18n/help.ts";
import { PRICING_JSONLD_ID } from "../src/seo/pricing-jsonld.ts";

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

/** CSP 只声明浏览器允许什么，本身不会加载资源；检查真实资源引用前先把这些声明从打包后的 Worker 中剔除。 */
function withoutCspDeclarations(file, content) {
  if (file !== "/_worker.js") return content;
  let result = content;
  for (const directive of MARKETING_CSP_REPORT_ONLY_DIRECTIVES) result = result.replaceAll(directive, "");
  return result;
}

const ENGLISH = htmlLang("en");
const CHINESE = htmlLang("zh");
const HAN = /\p{Script=Han}/u;
const NON_RENDERED = new Set(["script", "style", "template"]);
const USER_FACING_ATTRIBUTES = new Set(["alt", "aria-label", "placeholder", "title", "data-frame-title"]);
const LANGUAGE_LINK_LABELS = new Set(["中文", "简体中文", "中文首页"]);
const NOT_FOUND_COPY = new Set([
  "页面不存在或已被移动。链接可能已过期，可以从下面的入口继续。",
  "Open workspace · 进入工作空间",
]);
// /pricing/ 同时承载中国客户的独立付款链接。逐句保留现有文案。
const PAYMENT_LINK_COPY = new Set([
  "Paddle 付款",
  "沙箱测试环境，付款不会扣款。",
  "我同意",
  "服务条款",
  "隐私政策",
  "退款政策",
  "打开付款页面",
]);

function attribute(element, name) {
  return element?.attrs?.find((item) => item.name === name)?.value;
}

function readPage(content) {
  const document = parse(content, { scriptingEnabled: false });
  const root = document.childNodes.find((node) => node.nodeName === "html");
  const head = root.childNodes.find((node) => node.nodeName === "head");
  const body = root.childNodes.find((node) => node.nodeName === "body");
  const links = head.childNodes.filter((node) => node.nodeName === "link");
  const metas = head.childNodes.filter((node) => node.nodeName === "meta");
  const metaByName = (name) => attribute(metas.find((node) => attribute(node, "name") === name), "content");
  const metaByProperty = (name) => attribute(metas.find((node) => attribute(node, "property") === name), "content");
  return {
    lang: attribute(root, "lang"),
    title: head.childNodes.find((node) => node.nodeName === "title"),
    body,
    structuredData: head.childNodes.filter((node) => node.nodeName === "script" && attribute(node, "type") === "application/ld+json"),
    noindex: metas.some((node) => attribute(node, "name") === "robots"
      && attribute(node, "content")?.split(/[,\s]+/u).includes("noindex")),
    canonical: attribute(links.find((link) => attribute(link, "rel") === "canonical"), "href"),
    alternates: links.filter((link) => attribute(link, "rel")?.toLowerCase().split(/\s+/u).includes("alternate")
      && attribute(link, "hreflang") !== undefined),
    description: metaByName("description"),
    ogTitle: metaByProperty("og:title"),
    ogDescription: metaByProperty("og:description"),
    ogUrl: metaByProperty("og:url"),
    ogLocale: metaByProperty("og:locale"),
    ogImage: metaByProperty("og:image"),
  };
}

function findHreflangProblems(pages, englishHomeReady) {
  const problems = [];
  const published = new Map();
  for (const [route, page] of pages) {
    if (page.noindex || redirectFor(route, "", englishHomeReady)) continue;
    const href = new URL(route, SITE_ORIGIN).href;
    const alternates = new Map();
    for (const link of page.alternates) {
      const lang = attribute(link, "hreflang");
      if (alternates.has(lang)) problems.push(route + " 重复声明 hreflang=" + lang);
      alternates.set(lang, attribute(link, "href"));
    }
    published.set(href, { route, href, lang: route.startsWith("/zh/") ? CHINESE : ENGLISH, alternates });
  }

  for (const { route, href, lang, alternates } of published.values()) {
    // 同路径的 en / zh 页面即使双方都漏标，也必须互指。
    const counterpart = new URL(lang === ENGLISH ? "/zh" + route : route.slice("/zh".length), SITE_ORIGIN).href;
    const paired = published.get(counterpart);
    const expected = new Map([[lang, href]]);
    if (paired) expected.set(paired.lang, paired.href);
    const english = expected.get(ENGLISH) ?? alternates.get(ENGLISH);
    if (english) expected.set("x-default", english);
    for (const [language, target] of expected) {
      if (alternates.get(language) !== target) problems.push(route + " 的 hreflang=" + language + " 应指向 " + target);
    }
    for (const [language, target] of alternates) {
      if (expected.has(language)) continue;
      const other = published.get(target);
      // x-default 是兜底入口，指向任何语言的已发布页都合法（单语言页指向自身）。
      if (language === "x-default" && other) continue;
      if (!other || other.lang !== language) {
        problems.push(route + " 的 hreflang=" + language + " 未指向对应语言的站内页面：" + (target ?? "缺少 href"));
      } else if (other.alternates.get(lang) !== href) {
        problems.push(route + " 的 hreflang=" + language + " 缺少 " + other.route + " 的反向链接");
      }
    }
  }
  return problems;
}

function findEnglishCopyProblems(route, { body, title }) {
  const unexpected = new Set();
  function check(value, element, inPaymentLink) {
    const text = value.trim().replace(/\s+/gu, " ");
    if (!HAN.test(text) || text === "吉吉") return;
    if (element.tagName === "a" && attribute(element, "lang") === CHINESE
      && attribute(element, "href")?.startsWith("/zh/") && LANGUAGE_LINK_LABELS.has(text)) return;
    if (route === "/404.html" && NOT_FOUND_COPY.has(text)) return;
    if (route === "/help/" && element.tagName === "p"
      && !HAN.test(text.replace(/\((?:填报链接|门户催办|导出此人往来|导出全案往来)\)/gu, ""))) return;
    if (inPaymentLink && (PAYMENT_LINK_COPY.has(text) || /^（\d{4}-\d{2}-\d{2}）和$/u.test(text))) return;
    unexpected.add(text.slice(0, 120));
  }
  function visit(node, inPaymentLink = false) {
    if (!node || NON_RENDERED.has(node.nodeName)) return;
    const paymentLink = inPaymentLink || (route === "/pricing/" && node.tagName === "section"
      && attribute(node, "data-paddle-payment-link") !== undefined);
    if (node.nodeName === "#text") check(node.value, node.parentNode, paymentLink);
    for (const { name, value } of node.attrs ?? []) {
      if (USER_FACING_ATTRIBUTES.has(name) || name.startsWith("data-msg-") || (name === "value" && node.tagName === "input"
        && ["button", "submit", "reset"].includes(attribute(node, "type")))) check(value, node, paymentLink);
    }
    for (const child of node.childNodes ?? []) visit(child, paymentLink);
  }
  visit(title);
  visit(body);
  return [...unexpected].map((copy) => route + " 的英文页面含中文文案：" + copy);
}

const CHINESE_LEGACY_COPY = new Set(["Workspace DB", "Pre-release"]);
const UPPERCASE_ENGLISH_PHRASE = /\b[A-Z][A-Z0-9]+(?:\s+[A-Z][A-Z0-9]+)+\b/u;

/** 中文页允许保留产品名与技术名词，但不应留下英文界面装饰文案。 */
function findChineseCopyProblems(route, { body, title }) {
  const unexpected = new Set();
  function check(value) {
    const text = value.trim().replace(/\s+/gu, " ");
    if (!/[A-Za-z]/u.test(text)) return;
    if (CHINESE_LEGACY_COPY.has(text) || text.includes("Pre-release") || UPPERCASE_ENGLISH_PHRASE.test(text)) {
      unexpected.add(text.slice(0, 120));
    }
  }
  function visit(node) {
    if (!node || NON_RENDERED.has(node.nodeName)) return;
    if (node.nodeName === "#text") check(node.value);
    for (const { name, value } of node.attrs ?? []) {
      if (USER_FACING_ATTRIBUTES.has(name) || name.startsWith("data-msg-")) check(value);
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(title);
  visit(body);
  return [...unexpected].map((copy) => route + " 的中文页面残留英文界面文案：" + copy);
}

/** 跨语言站内链接必须显式标注目标语言，避免读者无预期地跳到另一语言。 */
function findCrossLanguageLinkProblems(route, { body }, sourceLang) {
  const problems = [];
  function visit(node) {
    if (!node) return;
    if (node.tagName === "a") {
      const href = attribute(node, "href");
      if (href && !href.startsWith("#")) {
        let target;
        try { target = new URL(href, SITE_ORIGIN); } catch { target = null; }
        if (target?.origin === SITE_ORIGIN) {
          const targetLang = target.pathname === "/zh" || target.pathname.startsWith("/zh/") ? CHINESE : ENGLISH;
          if (targetLang !== sourceLang && (attribute(node, "lang") !== targetLang || attribute(node, "hreflang") !== targetLang)) {
            problems.push(`${route} 的跨语言链接 ${href} 缺少 lang/hreflang=${targetLang}`);
          }
        }
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(body);
  return problems;
}

/** body 已有明确的营销站字体栈，不能被表单控件的 font:inherit 重置一起覆盖。 */
export function findFontInheritProblems(texts) {
  const problems = [];
  for (const [asset, content] of texts) {
    if (!asset.endsWith(".css")) continue;
    for (const match of content.matchAll(/([^\{\}]+)\{([^\{\}]*)\}/gu)) {
      const selectors = match[1].split(",").map((selector) => selector.trim());
      if (!selectors.includes("body")) continue;
      if (/(?:^|;)\s*font\s*:\s*inherit\b/u.test(match[2])) problems.push(asset + " 不应把 body 纳入 font:inherit 重置");
    }
  }
  return problems;
}

/** sitemap 与 robots 必须覆盖两种语言的全部可收录页面，且不得列出 404 或 noindex 页面。 */
export function findSitemapProblems(html, texts) {
  const problems = [];
  const robots = texts.get("/robots.txt");
  if (!robots) problems.push("缺少 robots.txt");
  else {
    if (!/^User-agent:\s*\*\s*$/imu.test(robots)) problems.push("robots.txt 缺少 User-agent: *");
    if (!/^Sitemap:\s*https:\/\/www\.maplayer\.top\/sitemap\.xml\s*$/imu.test(robots)) problems.push("robots.txt 缺少正确的 Sitemap 地址");
    if (/^Disallow:\s*\/\s*$/imu.test(robots)) problems.push("robots.txt 禁止了全站抓取");
  }

  const sitemap = texts.get("/sitemap.xml");
  if (!sitemap) {
    problems.push("缺少 sitemap.xml");
    return problems;
  }
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].map((match) => match[1]);
  const locSet = new Set(locs);
  if (locSet.size !== locs.length) problems.push("sitemap.xml 含重复 URL");

  const indexable = new Map();
  for (const [route, content] of html) {
    const page = readPage(content);
    if (!page.noindex) indexable.set(route, page);
  }
  for (const loc of locs) {
    let target;
    try { target = new URL(loc); } catch { target = null; }
    if (!target || target.origin !== SITE_ORIGIN) {
      problems.push(`sitemap.xml 含站外或非法 URL：${loc}`);
      continue;
    }
    const route = target.pathname;
    if (!html.has(route)) problems.push(`sitemap.xml 条目无对应页面：${route}`);
    else if (!indexable.has(route)) problems.push(`sitemap.xml 列出 noindex 页面：${route}`);
  }
  for (const route of indexable.keys()) {
    const location = new URL(route, SITE_ORIGIN).href;
    if (!locSet.has(location)) problems.push(`/sitemap.xml 缺少${route}`);
  }
  const paths = [...locSet].map((loc) => {
    try { return new URL(loc).pathname; } catch { return ""; }
  });
  if (!paths.some((route) => route === "/" || !route.startsWith("/zh/"))) problems.push("sitemap.xml 未覆盖英文页面");
  if (!paths.some((route) => route.startsWith("/zh/"))) problems.push("sitemap.xml 未覆盖中文页面");
  return problems;
}


/**
 * SEO 技术基线断言（构建产物）：
 * - title / description 唯一且长度在搜索展示范围内；
 * - 每页 JSON-LD 可解析、@type 齐全，价格与 FAQ 实体必须和页面数据源一致；
 * - sitemap 带 lastmod 与 xhtml:link 语言互指，且与页内 hreflang 一致；
 * - img 必须有 alt。
 */

/** 从 "$6,900" / "¥29,800" 展示串解析数字，与 src/seo/jsonld.ts 同一口径。 */
function parseUsd(display) {
  const match = display.match(/\$([\d,]+(?:\.\d+)?)/u);
  return match ? Number(match[1].replace(/,/gu, "")) : null;
}
function parseCny(display) {
  const match = display.match(/¥([\d,]+(?:\.\d+)?)/u);
  return match ? Number(match[1].replace(/,/gu, "")) : null;
}

function jsonldGraphs(scripts, route, problems) {
  const graphs = [];
  for (const script of scripts) {
    let parsed;
    try { parsed = JSON.parse(script.childNodes.map((node) => node.value ?? "").join("")); } catch {
      problems.push(route + " 的 JSON-LD 不是合法 JSON");
      continue;
    }
    if (parsed["@context"] !== "https://schema.org") problems.push(route + " 的 JSON-LD 缺少 @context");
    const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
    graphs.push(...nodes);
  }
  return graphs;
}

export function findSeoProblems(html, texts) {
  const problems = [];
  const titles = new Map();
  const descriptions = new Map();
  const TITLE_MAX = 60;
  const DESC_MIN = 25;
  const DESC_MAX = 165;

  for (const [route, content] of html) {
    const page = readPage(content);
    const titleText = page.title?.childNodes?.map((node) => node.value ?? "").join("").trim() ?? "";
    if (!page.noindex) {
      if (!titleText) problems.push(route + " 缺少 <title>");
      else {
        if (titleText.length > TITLE_MAX) problems.push(`${route} 的 title 过长（${titleText.length} 字符）：${titleText}`);
        if (titles.has(titleText)) problems.push(`${route} 与 ${titles.get(titleText)} 的 title 重复：${titleText}`);
        titles.set(titleText, route);
      }
      const desc = page.description ?? "";
      if (desc) {
        if (desc.length < DESC_MIN) problems.push(`${route} 的 description 过短（${desc.length} 字符）`);
        if (desc.length > DESC_MAX) problems.push(`${route} 的 description 过长（${desc.length} 字符）`);
        if (descriptions.has(desc)) problems.push(`${route} 与 ${descriptions.get(desc)} 的 description 重复`);
        descriptions.set(desc, route);
      }
    }

    // img alt：装饰图应显式 alt=""，不得缺失属性。
    for (const match of content.matchAll(/<img\b[^>]*>/gu)) {
      if (!/\salt=/u.test(match[0])) problems.push(`${route} 的 <img> 缺少 alt：${match[0].slice(0, 100)}`);
    }

    // JSON-LD：可索引页必须有结构化数据。
    const nodes = jsonldGraphs(page.structuredData, route, problems);
    const types = new Set(nodes.map((node) => node["@type"]));
    if (!page.noindex && types.size === 0) {
      problems.push(route + " 缺少 JSON-LD 结构化数据");
      continue;
    }
    if (types.size > 0 && !types.has("Organization")) problems.push(route + " 的 JSON-LD 缺少 Organization 节点");

    if (route === "/" || route === "/zh/") {
      for (const required of ["WebSite", "SoftwareApplication"]) {
        if (!types.has(required)) problems.push(`${route} 的 JSON-LD 缺少 ${required}`);
      }
    }
    if (route.endsWith("/pricing/")) {
      const pricingScripts = page.structuredData.filter((script) => attribute(script, "id") === PRICING_JSONLD_ID);
      const products = nodes.filter((node) => node["@type"] === "Product");
      const [product] = products;
      const pricingNodes = jsonldGraphs(pricingScripts, route, problems);
      if (pricingScripts.length !== 1 || products.length !== 1
        || pricingNodes.length !== 1 || pricingNodes[0]?.["@type"] !== "Product") {
        problems.push(route + " 的 Product JSON-LD 必须单独放在可按区域改写的脚本中");
      }
      if (!product) problems.push(route + " 的 JSON-LD 缺少 Product");
      else {
        const offers = Array.isArray(product.offers) ? product.offers : [];
        const license = privateCloud.find((row) => row.item === "Software license");
        const expected = new Map([[parseUsd(license.price.usd), "license"]]);
        for (const plan of hosted) expected.set(parseUsd(plan.annual.usd), plan.plan);
        for (const [price, label] of expected) {
          if (!offers.some((offer) => offer.price === price && offer.priceCurrency === "USD")) {
            problems.push(`${route} 的 Product offers 缺少与页面一致的 ${label} 价格 ${price} USD`);
          }
        }
        const expectedCny = new Map([[parseCny(license.price.cny), "license CNY"]]);
        for (const plan of hosted) expectedCny.set(parseCny(plan.annual.cny), plan.plan + " CNY");
        for (const [price, label] of expectedCny) {
          if (price == null) continue;
          if (!offers.some((offer) => offer.price === price && offer.priceCurrency === "CNY")) {
            problems.push(`${route} 的 Product offers 缺少与页面一致的 ${label} 价格 ${price} CNY`);
          }
        }
      }
    }
    if (route.endsWith("/help/")) {
      const faq = nodes.find((node) => node["@type"] === "FAQPage");
      if (!faq) problems.push(route + " 的 JSON-LD 缺少 FAQPage");
      else {
        const entities = Array.isArray(faq.mainEntity) ? faq.mainEntity : [];
        if (entities.length !== helpFaq.length) {
          problems.push(`${route} 的 FAQPage 实体数 ${entities.length} 与 helpFaq ${helpFaq.length} 不一致`);
        }
        const lang = route.startsWith("/zh/") ? "zh" : "en";
        for (const item of helpFaq) {
          if (!entities.some((entity) => entity.name === item.title[lang]
            && entity.acceptedAnswer?.text === item.body[lang])) {
            problems.push(`${route} 的 FAQPage 缺少与页面一致的问题：${item.title[lang]}`);
          }
        }
      }
    }
    // 非首页可索引文档页应有 BreadcrumbList。
    if (!page.noindex && route !== "/" && route !== "/zh/" && types.size > 0 && !types.has("BreadcrumbList")) {
      problems.push(route + " 的 JSON-LD 缺少 BreadcrumbList");
    }
  }

  // sitemap lastmod 与 xhtml:link 互指。
  const sitemap = texts.get("/sitemap.xml");
  if (sitemap) {
    const blocks = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/gu)].map((match) => match[1]);
    if (!sitemap.includes("xmlns:xhtml")) problems.push("sitemap.xml 缺少 xmlns:xhtml 命名空间");
    for (const block of blocks) {
      const loc = block.match(/<loc>([^<]+)<\/loc>/u)?.[1] ?? "?";
      if (!/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/u.test(block)) problems.push(`sitemap.xml ${loc} 缺少 lastmod`);
      const links = [...block.matchAll(/hreflang="([^"]+)" href="([^"]+)"/gu)];
      if (links.length === 0) problems.push(`sitemap.xml ${loc} 缺少 xhtml:link 语言互指`);
      else {
        if (!links.some(([, lang]) => lang === "x-default")) problems.push(`sitemap.xml ${loc} 缺少 x-default 互指`);
        // 互指必须与页内 hreflang 一致。
        const path = new URL(loc).pathname;
        const content = html.get(path);
        if (content) {
          const pageLinks = new Map([...content.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"/gu)]
            .map((match) => [match[1], match[2]]));
          for (const [, lang, href] of links) {
            if (pageLinks.get(lang) !== href) problems.push(`sitemap.xml ${loc} 的 ${lang} 互指与页内 hreflang 不一致`);
          }
        }
      }
    }
  }
  return problems;
}

/**
 * 全站合规与多语言规则。
 * @param {Map<string, string>} html 路由 → HTML
 * @param {Map<string, string>} texts 资源路径 → 文本内容（HTML / CSS / JS / XML / TXT）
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
  for (const [file, original] of texts) {
    const content = withoutCspDeclarations(file, original);
    for (const host of FORBIDDEN_HOSTS) {
      if (content.includes(host)) problems.push(`${file} 引用了未经同意的第三方域名 ${host}`);
    }
  }
  const pages = new Map();
  for (const [route, content] of html) {
    const page = readPage(content);
    const expectedLang = route.startsWith("/zh/") ? CHINESE : ENGLISH;
    if (!page.lang) problems.push(route + " 缺少 <html lang>");
    else if (page.lang !== expectedLang) problems.push(route + " 的 lang 应为 " + expectedLang + "，实际为 " + page.lang);
    if (!page.noindex && !page.canonical?.startsWith(SITE_ORIGIN + "/")) problems.push(route + " 缺少 canonical");

    // canonical 缺失已经单独报错，避免同一页面级联出一串 OG 缺失；noindex 页面仍检查分享标签。
    if (page.canonical || page.noindex) {
      const pageUrl = new URL(route, SITE_ORIGIN).href;
      const expectedOgLocale = expectedLang === ENGLISH ? "en_US" : "zh_CN";
      if (!page.description) problems.push(route + " 缺少 meta description");
      if (!page.ogTitle) problems.push(route + " 缺少 og:title");
      if (!page.ogDescription) problems.push(route + " 缺少 og:description");
      if (page.canonical && page.ogUrl !== pageUrl) problems.push(route + " 的 og:url 应指向 " + pageUrl);
      if (page.ogLocale !== expectedOgLocale) problems.push(route + " 的 og:locale 应为 " + expectedOgLocale);
      if (!page.ogImage?.startsWith(SITE_ORIGIN + "/")) problems.push(route + " 缺少站内绝对地址 og:image");
      if (page.canonical && page.canonical !== pageUrl) problems.push(route + " 的 canonical 应指向 " + pageUrl);
      if (expectedLang === ENGLISH && (HAN.test(page.description ?? "") || HAN.test(page.ogDescription ?? ""))) {
        problems.push(route + " 的英文 meta/OG description 含中文");
      }
      if (expectedLang === CHINESE && (!HAN.test(page.description ?? "") || !HAN.test(page.ogDescription ?? ""))) {
        problems.push(route + " 的中文 meta/OG description 缺少中文");
      }
    }

    if (expectedLang === ENGLISH) problems.push(...findEnglishCopyProblems(route, page));
    if (expectedLang === CHINESE) problems.push(...findChineseCopyProblems(route, page));
    problems.push(...findCrossLanguageLinkProblems(route, page, expectedLang));
    pages.set(route, page);
  }
  problems.push(...findFontInheritProblems(texts));
  problems.push(...findHreflangProblems(pages, englishHomeReady));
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
    if (!/\.(?:html|css|js|xml|txt)$/u.test(file)) continue;
    const content = await readFile(path.join(root, file), "utf8");
    texts.set(asset, content);
    if (!file.endsWith(".html")) continue;
    pages.set(route, collectPage(content));
    html.set(route, content);
  }
  const problems = findBrokenLinks(pages, assets).map((item) => `${item.route} → ${item.link}：${item.reason}`);
  problems.push(...legalGate(html), ...pricingParityGate(html));
  problems.push(...findPolicyProblems(html, texts, assets));
  for (const rule of REQUIRED) {
    if (!rule.pattern.test(html.get(rule.route) ?? "")) problems.push(`${rule.route} 缺少${rule.label}`);
  }
  problems.push(...findSitemapProblems(html, texts));
  problems.push(...findSeoProblems(html, texts));
  return { pages: pages.size, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../dist/client/", import.meta.url));
  const { pages, problems } = await checkSite(root);
  if (problems.length > 0) {
    console.error(`静态站点检查失败（${problems.length} 项）：\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log("静态站点检查通过：" + pages + " 个页面，链接、关键入口与多语言门禁通过。");
}
