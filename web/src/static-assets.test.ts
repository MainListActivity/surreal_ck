import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const headers = readFileSync(fileURLToPath(new URL("../public/_headers", import.meta.url)), "utf8");

describe("Pages 静态资源缓存与 404", () => {
  test("指纹 assets 长缓存且 immutable", () => {
    expect(headers).toContain("/assets/*\n  Cache-Control: public, max-age=31536000, immutable");
  });

  test("assets 目录有最近 404 页，缺失文件不会回退成 SPA HTML", () => {
    const notFound = readFileSync(fileURLToPath(new URL("../public/assets/404.html", import.meta.url)), "utf8");
    expect(notFound).toContain("404");
    expect(headers.indexOf("/assets/*")).toBeLessThan(headers.indexOf("/assets/404.html"));
  });
});
