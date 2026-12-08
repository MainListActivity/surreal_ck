import { describe, expect, test } from "bun:test";
// @ts-expect-error 构建脚本是无类型声明的 ESM
import { collectPage, findBrokenLinks, findFontInheritProblems, findPolicyProblems, findSitemapProblems, pageRoute, workerExportNames } from "../scripts/check-site.mjs";
import { MARKETING_CSP_REPORT_ONLY_DIRECTIVES } from "../src/edge/security-policy";

const SITE = "https://www.maplayer.top";
const edgeFiles = new Set(["/_worker.js", "/_routes.json"]);

function page(route: string, lang: string, alternates: Record<string, string>, body = ""): string {
  const links = Object.entries(alternates).map(([locale, target]) => {
    const url = new URL(target, SITE);
    return '<link href="' + url.href + '" hreflang="' + locale + '" rel="alternate">';
  });
  const pageUrl = SITE + route;
  const ogLocale = lang === "en" ? "en_US" : "zh_CN";
  const summary = lang === "en" ? "Page summary" : "中文摘要";
  return '<html lang="' + lang + '"><head><link rel="canonical" href="' + pageUrl + '">'
    + links.join("")
    + '<meta name="description" content="' + summary + '">'
    + '<meta property="og:title" content="Page title">'
    + '<meta property="og:description" content="' + summary + '">'
    + '<meta property="og:url" content="' + pageUrl + '">'
    + '<meta property="og:locale" content="' + ogLocale + '">'
    + '<meta property="og:image" content="' + SITE + '/og.png">'
    + '</head><body>' + body + '</body></html>';
}

describe("静态站点链接检查", () => {
  test("目录格式页面映射为带尾斜杠路由", () => {
    expect(pageRoute("index.html")).toBe("/");
    expect(pageRoute("zh/bankruptcy/index.html")).toBe("/zh/bankruptcy/");
    expect(pageRoute("404.html")).toBe("/404.html");
  });

  test("识别缺失页面、缺失锚点，并忽略外链", () => {
    const pages = new Map([
      ["/zh/", collectPage('<a href="#download">下载</a><a href="/zh/bankruptcy/">专题</a><a href="#missing">x</a><section id="download"></section><a href="https://github.com/x">gh</a><a href="mailto:a@b.c">m</a>')],
      ["/zh/bankruptcy/", collectPage('<a href="/zh/#templates">模板</a><a href="/zh/trial/">试用</a><link href="/favicon.svg" />')],
    ]);
    const broken = findBrokenLinks(pages, new Set(["/favicon.svg"]));
    expect(broken).toEqual([
      { route: "/zh/", link: "#missing", reason: "缺少锚点 #missing" },
      { route: "/zh/bankruptcy/", link: "/zh/#templates", reason: "缺少锚点 #templates" },
      { route: "/zh/bankruptcy/", link: "/zh/trial/", reason: "目标不存在" },
    ]);
  });

  test("被边缘跳走的页面不检查其站内链接", () => {
    const pages = new Map([
      ["/", collectPage('<a href="#private-cloud">x</a>')],
      ["/zh/", collectPage("")],
    ]);
    expect(findBrokenLinks(pages, new Set(), false)).toEqual([]);
    // 英文站上线后 / 正常提供，其链接要检查。
    expect(findBrokenLinks(pages, new Set(), true)).toEqual([{ route: "/", link: "#private-cloud", reason: "缺少锚点 #private-cloud" }]);
  });

  test("边缘会跳转的路径按跳转目标检查", () => {
    const pages = new Map([
      ["/zh/", collectPage('<a href="/">首页</a><a href="/trial/">旧试用</a><a href="/terms/">旧协议</a>')],
      ["/zh/trial/", collectPage("")],
    ]);
    // / 与 /trial/ 跳到存在的页面；/terms/ 跳到的 /zh/terms/ 不存在。
    expect(findBrokenLinks(pages, new Set(), false)).toEqual([
      { route: "/zh/", link: "/terms/", reason: "目标不存在" },
    ]);
  });
});

describe("合规与多语言门禁", () => {
  const goodZh = page("/zh/", "zh-Hans", { "zh-Hans": "/zh/" });
  const edge = new Set(["/_worker.js", "/_routes.json"]);

  test("合规页面通过", () => {
    expect(findPolicyProblems(new Map([["/zh/", goodZh]]), new Map([["/zh/index.html", goodZh]]), edge)).toEqual([]);
  });

  test("拦截第三方字体、错误语言、缺 canonical 与缺边缘文件", () => {
    const html = new Map([["/zh/trial/", '<html lang="zh-CN"><head></head></html>']]);
    const texts = new Map([["/_astro/a.css", "@import url(https://fonts.googleapis.com/css2?family=X)"]]);
    expect(findPolicyProblems(html, texts, new Set(["/_worker.js"]))).toEqual([
      "/_astro/a.css 引用了未经同意的第三方域名 fonts.googleapis.com",
      "/zh/trial/ 的 lang 应为 zh-Hans，实际为 zh-CN",
      "/zh/trial/ 缺少 canonical",
      "/zh/trial/ 的 hreflang=zh-Hans 应指向 https://www.maplayer.top/zh/trial/",
      "缺少边缘文件 /_routes.json",
    ]);
  });

  test("CSP 白名单声明不视为加载，真实的 Cloudflare Insights 脚本引用仍被拦截", () => {
    const cspOnly = MARKETING_CSP_REPORT_ONLY_DIRECTIVES.map((directive) => JSON.stringify(directive)).join(",");
    expect(findPolicyProblems(new Map([["/zh/", goodZh]]), new Map([["/_worker.js", cspOnly]]), edgeFiles)).toEqual([]);
    const injected = cspOnly + ";script.src='https://static.cloudflareinsights.com/beacon.min.js'";
    expect(findPolicyProblems(new Map([["/zh/", goodZh]]), new Map([["/_worker.js", injected]]), edgeFiles)).toEqual([
      "/_worker.js 引用了未经同意的第三方域名 static.cloudflareinsights.com",
    ]);
  });
});

describe("分享与 meta 标签", () => {
  test("拦截英文 meta description 中文、错误的 og:url 与 og:locale", () => {
    const route = "/pricing/";
    let html = page(route, "en", { en: route, "x-default": route });
    html = html.replace('content="Page summary">', 'content="中文摘要">');
    html = html.replace(`<meta property="og:url" content="${SITE}${route}">`, `<meta property="og:url" content="${SITE}/zh/pricing/">`);
    html = html.replace('<meta property="og:locale" content="en_US">', '<meta property="og:locale" content="zh_CN">');
    expect(findPolicyProblems(new Map([[route, html]]), new Map(), edgeFiles, true)).toEqual([
      `/pricing/ 的 og:url 应指向 ${SITE}/pricing/`,
      "/pricing/ 的 og:locale 应为 en_US",
      "/pricing/ 的英文 meta/OG description 含中文",
    ]);
  });

  test("有 canonical 的页面缺少分享标签时逐项报错", async () => {
    const { legalVersions } = await import("../src/legal/operator");
    const route = "/legal/terms/";
    const versionLine = `<small>Version ${legalVersions.terms.version} · Effective ${legalVersions.terms.effective}</small>`;
    const html = page(route, "en", { en: route, "x-default": route }, versionLine)
      .replace('<meta name="description" content="Page summary">', "")
      .replace('<meta property="og:title" content="Page title">', "")
      .replace('<meta property="og:description" content="Page summary">', "")
      .replace(`<meta property="og:image" content="${SITE}/og.png">`, "");
    expect(findPolicyProblems(new Map([[route, html]]), new Map(), edgeFiles, true)).toEqual([
      "/legal/terms/ 缺少 meta description",
      "/legal/terms/ 缺少 og:title",
      "/legal/terms/ 缺少 og:description",
      "/legal/terms/ 缺少站内绝对地址 og:image",
    ]);
  });
});

describe("hreflang", () => {
  const en = "/help/";
  const zh = "/zh/help/";
  const links = { en, "zh-Hans": zh, "x-default": en };

  test("接受双方互指、自引用，且默认入口是英文页", () => {
    const pages = new Map([[en, page(en, "en", links)], [zh, page(zh, "zh-Hans", links)]]);
    expect(findPolicyProblems(pages, new Map(), edgeFiles, true)).toEqual([]);
  });

  test("同时漏标两端也会失败", () => {
    const pages = new Map([
      [en, page(en, "en", { en, "x-default": en })],
      [zh, page(zh, "zh-Hans", { "zh-Hans": zh })],
    ]);
    expect(findPolicyProblems(pages, new Map(), edgeFiles, true)).toEqual([
      "/help/ 的 hreflang=zh-Hans 应指向 https://www.maplayer.top/zh/help/",
      "/zh/help/ 的 hreflang=en 应指向 https://www.maplayer.top/help/",
      "/zh/help/ 的 hreflang=x-default 应指向 https://www.maplayer.top/help/",
    ]);
  });

  test("拒绝重复声明、指向其他页面与错误的 x-default", () => {
    const bad = page(en, "en", { ...links, "zh-Hans": "/zh/", "x-default": zh })
      .replace("</head>", '<link href="https://www.maplayer.top/help/" hreflang="en" rel="alternate"></head>');
    const pages = new Map([[en, bad], [zh, page(zh, "zh-Hans", links)]]);
    expect(findPolicyProblems(pages, new Map(), edgeFiles, true)).toEqual([
      "/help/ 重复声明 hreflang=en",
      "/help/ 的 hreflang=zh-Hans 应指向 https://www.maplayer.top/zh/help/",
      "/help/ 的 hreflang=x-default 应指向 https://www.maplayer.top/help/",
    ]);
  });

  test("不同 slug 的翻译页同样需要反向链接，拒绝外链", () => {
    const alternate = "/zh/another/";
    const pages = new Map([
      [en, page(en, "en", { ...links, "zh-Hans": alternate })],
      [alternate, page(alternate, "zh-Hans", { "zh-Hans": alternate, en: "https://example.com/help/", "x-default": "https://example.com/help/" })],
    ]);
    expect(findPolicyProblems(pages, new Map(), edgeFiles, true)).toEqual([
      "/help/ 的 hreflang=zh-Hans 缺少 /zh/another/ 的反向链接",
      "/zh/another/ 的 hreflang=en 未指向对应语言的站内页面：https://example.com/help/",
    ]);
  });

  test("仅有中文版的页面只引用自身，预览首页跳转不要求英文替代链接", () => {
    const pages = new Map([
      ["/", page("/", "en", {})],
      ["/zh/", page("/zh/", "zh-Hans", { "zh-Hans": "/zh/" })],
    ]);
    expect(findPolicyProblems(pages, new Map(), edgeFiles, false)).toEqual([]);
  });
});

describe("英文页面可见中文", () => {
  const earlyAccess = "/early-access/";
  const check = (route: string, body: string) => findPolicyProblems(
    new Map([[route, page(route, "en", { en: route, "x-default": route }, body)]]),
    new Map(),
    edgeFiles,
    true,
  );

  test("扫描文本和可见字段，包括 HTML 实体和初始隐藏的交互文案", () => {
    expect(check(earlyAccess, '<p lang="zh-Hans">&#21517;&#31216;</p><input placeholder="公司名称" data-msg-failed="发送失败"><dialog><button type="button">关闭</button></dialog>'))
      .toEqual([
        "/early-access/ 的英文页面含中文文案：名称",
        "/early-access/ 的英文页面含中文文案：公司名称",
        "/early-access/ 的英文页面含中文文案：发送失败",
        "/early-access/ 的英文页面含中文文案：关闭",
      ]);
  });

  test("忽略脚本、样式、注释、模板、品牌与切换器，拒绝超出白名单的文字", () => {
    const body = '<!--中文--><script>const text = "测试";</script><style>.a::before{content:"标题"}</style>'
      + '<template><p>占位</p></template><svg aria-label="吉吉"></svg><a lang="zh-Hans" hreflang="zh-Hans" href="/zh/help/">简体中文</a>';
    expect(check(earlyAccess, body)).toEqual([]);
    expect(check(earlyAccess, body + '<p>吉吉客服</p><a lang="zh-Hans" hreflang="zh-Hans" href="/zh/">简体中文菜单</a>')).toEqual([
      "/early-access/ 的英文页面含中文文案：吉吉客服",
      "/early-access/ 的英文页面含中文文案：简体中文菜单",
    ]);
  });

  test("中文付款入口和帮助页旧版菜单名只在各自路由豁免", () => {
    expect(check("/help/", '<p>Open “Submission links” (填报链接).</p>')).toEqual([]);
    expect(check("/pricing/", '<section data-paddle-payment-link><h2>Paddle 付款</h2><p>（2026-12-03）和<a>退款政策</a>。</p></section>')).toEqual([]);
    expect(check(earlyAccess, '<section data-paddle-payment-link><h2>Paddle 付款</h2></section>')).toEqual([
      "/early-access/ 的英文页面含中文文案：Paddle 付款",
    ]);
    expect(check("/pricing/", '<section data-paddle-payment-link><h2>新付款功能</h2></section>')).toEqual([
      "/pricing/ 的英文页面含中文文案：新付款功能",
    ]);
  });
});

describe("中文页面文案与跨语言链接", () => {
  const zhRoute = "/zh/help/";
  const check = (route: string, body: string, lang = "zh-Hans") => findPolicyProblems(
    new Map([[route, page(route, lang, lang === "en" ? { [lang]: route, "x-default": route } : { [lang]: route }, body)]]),
    new Map(),
    edgeFiles,
    true,
  );

  test("拦截中文页残留的英文界面装饰文案", () => {
    expect(check(zhRoute, '<p>SCROLL TO EXPLORE</p><strong>Workspace DB</strong><span>测试版（Pre-release）</span>')).toEqual([
      "/zh/help/ 的中文页面残留英文界面文案：SCROLL TO EXPLORE",
      "/zh/help/ 的中文页面残留英文界面文案：Workspace DB",
      "/zh/help/ 的中文页面残留英文界面文案：测试版（Pre-release）",
    ]);
  });

  test("允许中文页使用产品名、技术名词与已标注的跨语言链接", () => {
    expect(check(zhRoute, '<p>AI 额度、Excel、CSV、macOS、GitHub Release</p><a lang="en" hreflang="en" href="/legal/refunds/">退款政策及申请方式（英文）</a>')).toEqual([]);
  });

  test("拒绝未标注目标语言的跨语言站内链接", () => {
    expect(check(zhRoute, '<a href="/legal/refunds/">退款政策</a>')).toEqual([
      "/zh/help/ 的跨语言链接 /legal/refunds/ 缺少 lang/hreflang=en",
    ]);
    expect(check("/help/", '<a href="/zh/help/">Chinese help</a>', "en")).toEqual([
      "/help/ 的跨语言链接 /zh/help/ 缺少 lang/hreflang=zh-Hans",
    ]);
  });
});

describe("全局字体重置", () => {
  test("拒绝把 body 纳入表单控件的 font:inherit 重置", () => {
    expect(findFontInheritProblems(new Map([["/site.css", "body{font-family:var(--font-sans)}body,button,input{font:inherit}"]]))).toEqual([
      "/site.css 不应把 body 纳入 font:inherit 重置",
    ]);
    expect(findFontInheritProblems(new Map([["/site.css", "body{font-family:var(--font-sans)}button,input{font:inherit}"]]))).toEqual([]);
  });
});

describe("sitemap 与 robots", () => {
  const en = page("/", "en", { en: "/" });
  const zh = page("/zh/", "zh-Hans", { "zh-Hans": "/zh/" });
  const sitemap = (urls: string[]) => `<?xml version="1.0"?><urlset>${urls.map((url) => `<url><loc>${SITE}${url}</loc></url>`).join("")}</urlset>`;
  const robots = "User-agent: *\nSitemap: https://www.maplayer.top/sitemap.xml\n";

  test("覆盖两种语言的全部可收录页面且不包含 noindex", () => {
    const html = new Map([["/", en], ["/zh/", zh]]);
    const texts = new Map([["/robots.txt", robots], ["/sitemap.xml", sitemap(["/", "/zh/"])]]);
    expect(findSitemapProblems(html, texts)).toEqual([]);
  });

  test("拦截缺失条目、无对应页面、noindex 条目与 robots 缺漏", () => {
    const noindexZh = zh.replace("</head>", '<meta name="robots" content="noindex"></head>');
    const html = new Map([["/", en], ["/zh/", noindexZh]]);
    const texts = new Map([["/robots.txt", "User-agent: *\n"], ["/sitemap.xml", sitemap(["/", "/zh/", "/missing/"])]]);
    expect(findSitemapProblems(html, texts)).toEqual([
      "robots.txt 缺少正确的 Sitemap 地址",
      "sitemap.xml 列出 noindex 页面：/zh/",
      "sitemap.xml 条目无对应页面：/missing/",
    ]);
  });
});

describe("上线前置条件", () => {
  test("英文站上线后不允许待填写的法律信息", async () => {
    const { legalVersions } = await import("../src/legal/operator");
    const route = "/legal/terms/";
    const html = new Map([[route, page(route, "en", { en: route, "x-default": route }, `operated by ⟦TO BE FILLED⟧ <small>Version ${legalVersions.terms.version} · Effective ${legalVersions.terms.effective}</small>`)]]);
    const edge = new Set(["/_worker.js", "/_routes.json"]);
    expect(findPolicyProblems(html, new Map(), edge, false)).toEqual([]);
    expect(findPolicyProblems(html, new Map(), edge, true)).toEqual([
      "/legal/terms/ 仍有待填写的法律信息（⟦TO BE FILLED⟧），英文站上线前必须补全",
    ]);
  });

  test("拦截未加载的旧字体族名", () => {
    const texts = new Map([["/_astro/a.css", '.x{font-family:"Noto Sans SC",sans-serif}'], ["/_astro/b.css", '.y{font-family:"Noto Sans SC Variable"}']]);
    expect(findPolicyProblems(new Map(), texts, new Set(["/_worker.js", "/_routes.json"]), false)).toEqual([
      '/_astro/a.css 使用了未加载的字体族名 ["\']Noto Sans SC["\']，应使用带 Variable 后缀的族名',
    ]);
  });
});

describe("边缘 Worker 导出检查", () => {
  test("识别打包产物的导出名", () => {
    expect(workerExportNames("var a=1,b={};export{b as default};")).toEqual(["default"]);
    expect(workerExportNames("var a=!1,b={};export{a as ENGLISH_HOME_READY,b as default};")).toEqual(["ENGLISH_HOME_READY", "default"]);
    expect(workerExportNames("export const x = 1; export default {}")).toEqual(["x", "default"]);
  });

  test("_worker.js 有非默认导出时报错", () => {
    const texts = new Map([["/_worker.js", "var a=!1,b={};export{a as ENGLISH_HOME_READY,b as default};"]]);
    expect(findPolicyProblems(new Map(), texts, new Set(["/_worker.js", "/_routes.json"]))).toEqual([
      "_worker.js 导出了 ENGLISH_HOME_READY：Workers 运行时只接受默认导出的处理函数，启动会失败",
    ]);
  });
});

describe("法律文本版本与生效日期门禁", () => {
  test("展示登记版本与生效日的法律页面通过；缺失或错位被拦截", async () => {
    const { legalVersions } = await import("../src/legal/operator");
    const legalHtml = new Map(Object.entries(legalVersions).map(([name, meta]) => {
      const route = `/legal/${name}/`;
      return [route, page(route, "en", { en: route, "x-default": route }, `<small>Version ${meta.version} · Effective ${meta.effective}</small>`)];
    }));
    const versionProblems = (problems: string[]) => problems.filter((p: string) => p.includes("版本号") || p.includes("生效日期"));
    expect(versionProblems(findPolicyProblems(new Map(legalHtml), new Map(), edgeFiles))).toEqual([]);

    const broken = new Map(legalHtml);
    broken.set("/legal/terms/", page("/legal/terms/", "en", { en: "/legal/terms/", "x-default": "/legal/terms/" }, "<small>Version 1999-01-01 · Effective January 1, 1999</small>"));
    broken.delete("/legal/refunds/");
    const problems = versionProblems(findPolicyProblems(new Map(broken), new Map(), edgeFiles));
    expect(problems).toContain(`/legal/terms/ 未展示登记版本号 ${legalVersions.terms.version}`);
    expect(problems).toContain(`/legal/terms/ 未展示登记生效日期 ${legalVersions.terms.effective}`);
    // 缺失的 /legal/refunds/ 不在本门禁报错（由死链与 sitemap 门禁覆盖）。
    expect(problems.some((p: string) => p.includes("/legal/refunds/"))).toBe(false);
  });
});
