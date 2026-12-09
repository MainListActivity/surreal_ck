import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pricingParityGate } from "../scripts/pricing-parity.mjs";
import { hosted, privateCloud } from "../src/i18n/price-display";

function fixture(unavailable: string) {
  const spans = (prices: Record<string, string | undefined>) => Object.entries(prices).map(([ccy, value]) => `<span class="${ccy}">${value}</span>`).join("");
  const table = (key: string, rows: string[]) => `<table data-price-table="${key}"><tbody>${rows.join("")}</tbody></table>`;
  return table("private", privateCloud.map(r => `<tr data-price-row="${r.item}"><th>Label</th><td>${spans({...r.price})}</td></tr>`))
    + table("hosted", hosted.map(r => `<tr data-price-row="${r.plan}"><th>Plan</th><td>${spans({...r.annual})}</td><td>${spans({usd: r.monthly, cny: unavailable})}</td></tr>`));
}
const en = fixture("—");
const zh = fixture("不提供").replaceAll(" / seat / year", " / 席 / 年");
const gate = (eng: string, cn: string) => pricingParityGate(new Map([["/pricing/", eng], ["/zh/pricing/", cn]]));
test("同一来源的金额相同即可：译文、币种单位与不提供标记可本地化", () => {
  expect(gate(en.replace("</tr>", "<td>3 seats</td></tr>"), zh)).toEqual([]);
});
test("阻断单语言价格漂移、双语同步偏离公共数据、缺失行、错位账期和额外金额", () => {
  const altered = zh.replace(privateCloud[0]!.price.usd, "$0.01");
  for (const cn of [altered, zh.replace('data-price-row="Team"', 'data-price-row="Business"'),
    zh.replace(hosted[0]!.monthly, hosted[0]!.annual.usd), zh.replace("不提供", "¥0"), zh.replace("不提供", "0"),
    zh.replace('class="eur"', 'class="usd"'), zh.replace("<td>", "<td>€0"), zh.replace("</tr>", "<td>€0</td></tr>")]) {
    expect(gate(en, cn).some(e => e.startsWith("/zh/pricing/"))).toBe(true);
  }
  expect(gate(en.replace(privateCloud[0]!.price.usd, "$0.01"), altered).some(e => e.startsWith("/pricing/"))).toBe(true);
  expect(gate(en, "").length).toBeGreaterThan(0);
});

test("两个语言模板都渲染公共目录，而不是维护独立报价副本", () => {
  for (const page of ["pricing", "zh/pricing"]) {
    const template = readFileSync(new URL(`../src/pages/${page}/index.astro`, import.meta.url), "utf8");
    expect(template).toMatch(/import\s*\{[^}]*\bprivateCloud\b[^}]*\}\s*from ["'][^"']*\/i18n\/price-display["']/u);
    expect(template).toMatch(/import\s*\{[^}]*\bhosted\b[^}]*\}\s*from ["'][^"']*\/i18n\/price-display["']/u);
    for (const catalog of ["privateCloud", "hosted"]) expect(template).toContain(catalog + ".map(");
  }
});
