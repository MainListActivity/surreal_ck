/** 价格取自可见价格表；欧洲边缘响应只列 EUR 私有云授权。 */
import { privateCloud, hosted } from "../i18n/price-display";
import { SITE_ORIGIN } from "../i18n/locales";

type JsonObject = Record<string, unknown>;

/** 从 "$6,900" / "¥29,800" 这类展示字符串解析数字与币种；解析不了就抛错——构建门禁会拦下。 */
function parsePrice(display: string): { amount: number; currency: "USD" | "EUR" | "CNY" } | null {
  const match = display.match(/([$€¥])([\d,]+(?:\.\d+)?)/u);
  if (!match) return null;
  const currency = match[1] === "$" ? "USD" : match[1] === "€" ? "EUR" : "CNY";
  return { amount: Number(match[2].replace(/,/gu, "")), currency };
}

function parseUsd(display: string): number {
  const parsed = parsePrice(display);
  if (!parsed || parsed.currency !== "USD") throw new Error(`无法解析 USD 价格: ${display}`);
  return parsed.amount;
}

function parseAnnualUsd(display: string): number {
  const matches = display.match(/\$[\d,]+(?:\.\d+)?/gu) ?? [];
  // 结构化数据沿用页面主口径：每席每月、按年付费。年总价留在页面旁注。
  return parseUsd(matches.at(0) ?? display);
}

export const PRICING_JSONLD_ID = "pricing-product-jsonld";

export function pricingJsonLd(view: "default" | "eu" = "default"): string {
  return JSON.stringify({ "@context": "https://schema.org", "@graph": [pricingProductNode(view)] });
}

function pricingProductNode(view: "default" | "eu"): JsonObject {
  const license = privateCloud.find((row) => row.item === "Software license");
  if (!license) throw new Error("price-display 缺少 Software license 行");
  const licenseOffer = {
    "@type": "Offer",
    name: "Private Cloud software license",
    url: `${SITE_ORIGIN}/pricing/`,
    availability: "https://schema.org/PreOrder",
  };
  const product = {
    "@type": "Product",
    name: "Jiji Workspace",
    brand: { "@id": `${SITE_ORIGIN}/#organization` },
    url: `${SITE_ORIGIN}/pricing/`,
  };
  if (view === "eu") {
    const eur = parsePrice(license.price.eur ?? "");
    // 区域页面不展示的价格不回退到其他币种，也不能夹带托管报价。
    const offers = eur?.currency === "EUR"
      ? [{ ...licenseOffer, price: eur.amount, priceCurrency: eur.currency }]
      : [];
    return { ...product, offers };
  }
  const offers: JsonObject[] = [{ ...licenseOffer, price: parseUsd(license.price.usd), priceCurrency: "USD" }];
  for (const plan of hosted) {
    offers.push({
      "@type": "Offer",
      name: `Hosted ${plan.plan} plan (per seat per month, billed annually)`,
      price: parseAnnualUsd(plan.annual.usd),
      priceCurrency: "USD",
      url: `${SITE_ORIGIN}/pricing/`,
      availability: "https://schema.org/InStock",
    });
  }
  // 中国区含税价与 USD 并列展示（schema.org 支持同商品多币种 Offer）。
  // 数字同样解析自展示串；单位与页面文案一致——CNY 托管价为「每席每年」，与 USD「每席每月」不是同一计费单位。
  const licenseCny = parsePrice(license.price.cny);
  if (licenseCny) {
    offers.push({
      "@type": "Offer",
      name: "Private Cloud software license (China, tax included)",
      price: licenseCny.amount,
      priceCurrency: "CNY",
      url: `${SITE_ORIGIN}/pricing/`,
      availability: "https://schema.org/PreOrder",
    });
  }
  for (const plan of hosted) {
    const cny = parsePrice(plan.annual.cny);
    if (cny) {
      offers.push({
        "@type": "Offer",
        name: `Hosted ${plan.plan} plan (per seat per year, China, tax included)`,
        price: cny.amount,
        priceCurrency: "CNY",
        url: `${SITE_ORIGIN}/pricing/`,
        availability: "https://schema.org/InStock",
      });
    }
  }
  return { ...product, offers };
}
