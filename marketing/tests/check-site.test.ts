import { describe, expect, test } from "bun:test";
// @ts-expect-error 构建脚本是无类型声明的 Node ESM
import { collectPage, findBrokenLinks, pageRoute } from "../scripts/check-site.mjs";

describe("静态站点链接检查", () => {
  test("目录格式页面映射为带尾斜杠路由", () => {
    expect(pageRoute("index.html")).toBe("/");
    expect(pageRoute("bankruptcy/index.html")).toBe("/bankruptcy/");
    expect(pageRoute("404.html")).toBe("/404.html");
  });

  test("识别缺失页面、缺失锚点，并忽略外链", () => {
    const pages = new Map([
      ["/", collectPage('<a href="#download">下载</a><a href="/bankruptcy/">专题</a><a href="#missing">x</a><section id="download"></section><a href="https://github.com/x">gh</a><a href="mailto:a@b.c">m</a>')],
      ["/bankruptcy/", collectPage('<a href="/#templates">模板</a><a href="/trial/">试用</a><link href="/favicon.svg" />')],
    ]);
    const broken = findBrokenLinks(pages, new Set(["/favicon.svg"]));
    expect(broken).toEqual([
      { route: "/", link: "#missing", reason: "缺少锚点 #missing" },
      { route: "/bankruptcy/", link: "/#templates", reason: "缺少锚点 #templates" },
      { route: "/bankruptcy/", link: "/trial/", reason: "目标不存在" },
    ]);
  });
});
