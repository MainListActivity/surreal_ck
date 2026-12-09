// 对真实构建 HTML 与同一报价来源逐格核对；不解析付款组件、套餐权益或品牌文案。
import { parse } from "parse5";
import { privateCloud, hosted } from "../src/i18n/price-display.ts";

const children = (n, tag) => (n.childNodes ?? []).filter(el => el.tagName === tag);
const attr = (n, name) => n.attrs?.find(a => a.name === name)?.value;
const text = n => n.value ?? (n.childNodes ?? []).map(text).join("");
const descendants = (n, tag) => [...children(n, tag), ...(n.childNodes ?? []).flatMap(el => descendants(el, tag))];
const money = s => (s ?? "").match(/[$€¥]\s*\d[\d,.]*/gu) ?? [];
const expectedTables = {
  private: privateCloud.map(r => [r.item, [r.price]]),
  hosted: hosted.map(r => [r.plan, [r.annual, { usd: r.monthly, cny: null }]]),
};

export function pricingParityGate(html) {
  const errors = [];
  for (const route of ["/pricing/", "/zh/pricing/"]) {
    const tables = descendants(parse(html.get(route) ?? ""), "table");
    for (const [tableKey, expected] of Object.entries(expectedTables)) {
      const fail = why => errors.push(`${route} [${tableKey}] ${why}`);
      const found = tables.filter(t => attr(t, "data-price-table") === tableKey);
      if (found.length !== 1) { fail("缺少唯一价格表"); continue; }
      const rows = children(found[0], "tbody").flatMap(b => children(b, "tr"));
      if (rows.length !== expected.length) fail("价格行数与公共数据不一致");
      for (const [id, cols] of expected) {
        const matches = rows.filter(r => attr(r, "data-price-row") === id);
        if (matches.length !== 1) { fail(`缺少唯一行 ${id}`); continue; }
        const cells = children(matches[0], "td");
        if (cells.slice(cols.length).some(cell => money(text(cell)).length > 0)) fail(`${id} 的非价格列含额外金额`);
        for (const [index, currencies] of cols.entries()) {
          const cell = cells[index];
          if (!cell) { fail(`${id} 缺少价格列 ${index + 1}`); continue; }
          const amounts = [];
          for (const [currency, value] of Object.entries(currencies)) {
            const key = `${id} 第 ${index + 1} 列 ${currency}`;
            const spans = descendants(cell, "span").filter(n => attr(n, "class")?.split(/\s+/u).includes(currency));
            const want = money(value);
            const rendered = text(spans[0] ?? {});
            if (spans.length !== 1 || (value === null && /\d/u.test(rendered)) || JSON.stringify(money(rendered)) !== JSON.stringify(want)) fail(key + " 与公共报价不符");
            amounts.push(...want);
          }
          if (JSON.stringify(money(text(cell)).sort()) !== JSON.stringify(amounts.sort())) fail(`${id} 第 ${index + 1} 列出现缺失或额外金额`);
        }
      }
    }
  }
  return errors;
}
