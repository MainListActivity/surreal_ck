// #577 匿名可验部分：公开页面无中文/英文残留错配。只读、无需登录，可直接在生产跑。
// 覆盖：营销站英文 canonical（/）无中文残留；/zh/ 页面为中文；应用登录页加载无 console 错。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";

const CJK = /[一-鿿]/;

test.use({ baseURL: undefined });

test("anon-577: 营销站英文页 / 无中文残留", async ({ request }) => {
  const res = await request.get("https://www.maplayer.top/");
  expect(res.status(), "英文 canonical / 应 200").toBe(200);
  const html = await res.text();
  // 剔除 script/style 与「指向中文版的语言切换链接」（intentional，标签本身用中文书写）
  // 后检查正文可见文本的中文残留
  const visible = html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<a[^>]*href="[^"]*\/zh[^"]*"[^>]*>[\s\S]*?<\/a>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;/g, " ");
  const cjkMatch = visible.match(new RegExp(`.{0,30}${CJK.source}.{0,30}`));
  expect(cjkMatch, `英文页正文不应有中文残留，发现：${cjkMatch?.[0] ?? ""}`).toBeNull();
});

test("anon-577: 营销站 /zh/ 页面 200 且含中文", async ({ request }) => {
  const res = await request.get("https://www.maplayer.top/zh/");
  expect(res.status(), "/zh/ 应 200").toBe(200);
  const html = await res.text();
  expect(CJK.test(html), "/zh/ 应含中文内容").toBe(true);
});

test("anon-577: 应用登录页加载且无致命 console 错误", async ({ page }) => {
  const env = qaEnv();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto(`${env.baseUrl}/auth/login`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5_000);
  // 页面应渲染品牌或登录结构（SPA shell）
  const bodyText = await page.locator("body").textContent();
  expect(bodyText?.trim().length ?? 0, "登录页应有可见内容").toBeGreaterThan(0);
  // 配置错误页也有文字，不能当成正常渲染。
  await expect(page.locator(".sck-runtime-config-error"), "登录页不应是「网页配置无效」").toHaveCount(0);
  expect(errors, `登录页不应有未捕获异常：${errors.join(" | ")}`).toEqual([]);
});

test("anon-577: 营销站 legal 页面可匿名访问", async ({ request }) => {
  for (const path of ["/legal/terms/", "/legal/privacy/"]) {
    const res = await request.get(`https://www.maplayer.top${path}`);
    expect(res.status(), `${path} 应 200`).toBe(200);
  }
});

import { probeClaimsEntry } from "../helpers/claims-entry";

for (let sample = 1; sample <= 5; sample++) {
  test("公开申报合成失效入口弱网 #" + sample, async ({ browser }) => {
    test.setTimeout(180_000);
    await probeClaimsEntry(browser, "/claims/qa-acceptance/invalid-qa-probe", "invalid");
  });
}
