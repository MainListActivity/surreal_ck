// 匿名页面 SEO 标签核验：营销页 title/description/canonical/hreflang 中英互指；
// 应用页应为 noindex（登录后产品不被索引）。只读、匿名可跑。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";

const MARKETING = "https://www.maplayer.top";

const PAIRS: { label: string; url: string; expectLang: string; altLang: string; altContains: string }[] = [
  { label: "mkt-en-home", url: `${MARKETING}/`, expectLang: "en", altLang: "zh-Hans", altContains: "/zh/" },
  { label: "mkt-zh-home", url: `${MARKETING}/zh/`, expectLang: "zh-Hans", altLang: "en", altContains: "maplayer.top/" },
  { label: "mkt-en-pricing", url: `${MARKETING}/pricing/`, expectLang: "en", altLang: "zh-Hans", altContains: "/zh/pricing" },
  { label: "mkt-zh-pricing", url: `${MARKETING}/zh/pricing/`, expectLang: "zh-Hans", altLang: "en", altContains: "/pricing/" },
  { label: "mkt-en-terms", url: `${MARKETING}/legal/terms/`, expectLang: "en", altLang: "zh-Hans", altContains: "/zh/terms" },
  { label: "mkt-zh-terms", url: `${MARKETING}/zh/terms/`, expectLang: "zh-Hans", altLang: "en", altContains: "/legal/terms" },
  { label: "mkt-en-privacy", url: `${MARKETING}/legal/privacy/`, expectLang: "en", altLang: "zh-Hans", altContains: "/zh/privacy" },
  { label: "mkt-zh-privacy", url: `${MARKETING}/zh/privacy/`, expectLang: "zh-Hans", altLang: "en", altContains: "/legal/privacy" },
];

test("anon-seo: 营销页 title/description/canonical/hreflang 齐全且中英互指", async ({ request }) => {
  for (const p of PAIRS) {
    const res = await request.get(p.url);
    expect(res.status(), `${p.label} 应 200`).toBe(200);
    const html = await res.text();

    const title = /<title[^>]*>([^<]+)<\/title>/.exec(html);
    expect(title, `${p.label} 缺 <title>`).toBeTruthy();

    const desc = /<meta name="description" content="([^"]+)"/.exec(html);
    expect(desc, `${p.label} 缺 meta description`).toBeTruthy();

    const canon = /<link rel="canonical" href="([^"]+)"/.exec(html);
    expect(canon, `${p.label} 缺 canonical`).toBeTruthy();

    const hreflangs = [...html.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)];
    const byLang = Object.fromEntries(hreflangs.map((m) => [m[1], m[2]]));
    expect(byLang.en, `${p.label} 缺 hreflang=en`).toBeTruthy();
    expect(byLang["zh-Hans"], `${p.label} 缺 hreflang=zh-Hans`).toBeTruthy();
    expect(byLang["x-default"], `${p.label} 缺 hreflang=x-default`).toBeTruthy();

    // 中英互指：当前语言应自指 canonical 同 URL，另一语言指向对应版本
    const alt = byLang[p.altLang === "en" ? "en" : "zh-Hans"];
    expect(
      alt.includes(p.altContains.replace(/\/$/, "")) || alt.includes(p.altContains),
      `${p.label} 的 ${p.altLang} 互指应含 ${p.altContains}（实际 ${alt}）`,
    ).toBe(true);
  }
});

test("anon-seo: 应用页面应 noindex（登录态产品不被索引）", async ({ request }) => {
  const env = qaEnv();
  for (const path of ["/auth/login", "/meeting/guest"]) {
    const res = await request.get(`${env.baseUrl}${path}`);
    const html = await res.text();
    const robots = /<meta name="robots" content="([^"]+)"/i.exec(html);
    expect(robots, `${path} 应有 robots meta`).toBeTruthy();
    expect(robots![1], `${path} 应 noindex`).toContain("noindex");
  }
});
