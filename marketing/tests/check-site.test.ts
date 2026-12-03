import { describe, expect, test } from "bun:test";
// @ts-expect-error 构建脚本是无类型声明的 ESM
import { collectPage, findBrokenLinks, findPolicyProblems, pageRoute, workerExportNames } from "../scripts/check-site.mjs";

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
  const goodZh = '<html lang="zh-Hans"><head><link rel="canonical" href="https://www.maplayer.top/zh/" /></head></html>';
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
      "缺少边缘文件 /_routes.json",
    ]);
  });
});

describe("上线前置条件", () => {
  test("英文站上线后不允许待填写的法律信息", () => {
    const html = new Map([["/legal/terms/", '<html lang="en"><link rel="canonical" href="https://www.maplayer.top/legal/terms/" />operated by ⟦TO BE FILLED⟧</html>']]);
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
