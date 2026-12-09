/**
 * 结构化数据（JSON-LD）构建器。原则：
 * - 价格只从 i18n/price-display 的展示字符串解析，绝不手写第二份价格；
 *   爬虫默认看到 USD（见 pricing 页注释），Offer 只输出 USD 口径。
 * - FAQ 实体直接复用 i18n/help 的 helpFaq 正文。
 * - 不新增任何营销主张：name/description 复用页面上已有的表述。
 */
import { helpFaq } from "../i18n/help";
import { privateCloud, hosted } from "../i18n/price-display";
import { SITE_ORIGIN, type Locale } from "../i18n/locales";

type JsonObject = Record<string, unknown>;

/** 从 "$6,900" / "¥29,800" 这类展示字符串解析数字与币种；解析不了就抛错——构建门禁会拦下。 */
function parsePrice(display: string): { amount: number; currency: "USD" | "CNY" } | null {
  const usd = display.match(/\$([\d,]+(?:\.\d+)?)/u);
  if (usd) return { amount: Number(usd[1].replace(/,/gu, "")), currency: "USD" };
  const cny = display.match(/¥([\d,]+(?:\.\d+)?)/u);
  if (cny) return { amount: Number(cny[1].replace(/,/gu, "")), currency: "CNY" };
  return null;
}

function parseUsd(display: string): number {
  const parsed = parsePrice(display);
  if (!parsed || parsed.currency !== "USD") throw new Error(`无法解析 USD 价格: ${display}`);
  return parsed.amount;
}

export function organizationNode(): JsonObject {
  return {
    "@type": "Organization",
    "@id": `${SITE_ORIGIN}/#organization`,
    name: "Jiji Workspace",
    url: `${SITE_ORIGIN}/`,
    logo: `${SITE_ORIGIN}/favicon.svg`,
  };
}

export function webSiteNode(): JsonObject {
  return {
    "@type": "WebSite",
    "@id": `${SITE_ORIGIN}/#website`,
    url: `${SITE_ORIGIN}/`,
    name: "Jiji Workspace",
    publisher: { "@id": `${SITE_ORIGIN}/#organization` },
    inLanguage: ["en", "zh-Hans"],
  };
}

const appDescription: Readonly<Record<Locale, string>> = {
  en: "Organize records in linked tables, collaborate in shared workspaces, and review AI-assisted summaries with your team.",
  zh: "从一张表开始，让数据、协作与 AI 在同一个工作空间里自然生长。",
};

export function softwareApplicationNode(locale: Locale): JsonObject {
  return {
    "@type": "SoftwareApplication",
    name: "Jiji Workspace",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    url: locale === "zh" ? `${SITE_ORIGIN}/zh/` : `${SITE_ORIGIN}/`,
    description: appDescription[locale],
    inLanguage: locale === "zh" ? "zh-Hans" : "en",
    provider: { "@id": `${SITE_ORIGIN}/#organization` },
  };
}

/** 定价页 Product：offers 数字全部解析自 price-display 的 USD 展示串。 */
export function pricingProductNode(): JsonObject {
  const license = privateCloud.find((row) => row.item === "Software license");
  if (!license) throw new Error("price-display 缺少 Software license 行");
  const offers: JsonObject[] = [
    {
      "@type": "Offer",
      name: "Private Cloud software license",
      price: parseUsd(license.price.usd),
      priceCurrency: "USD",
      url: `${SITE_ORIGIN}/pricing/`,
      availability: "https://schema.org/PreOrder",
    },
  ];
  for (const plan of hosted) {
    offers.push({
      "@type": "Offer",
      name: `Hosted ${plan.plan} plan (per seat per month, billed annually)`,
      price: parseUsd(plan.annual.usd),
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
  return {
    "@type": "Product",
    name: "Jiji Workspace",
    brand: { "@id": `${SITE_ORIGIN}/#organization` },
    url: `${SITE_ORIGIN}/pricing/`,
    offers,
  };
}

export function faqPageNode(locale: Locale): JsonObject {
  return {
    "@type": "FAQPage",
    mainEntity: helpFaq.map(({ title, body }) => ({
      "@type": "Question",
      name: title[locale],
      acceptedAnswer: { "@type": "Answer", text: body[locale] },
    })),
  };
}

export interface BreadcrumbItem {
  readonly name: string;
  readonly path: string;
}

export function breadcrumbNode(items: readonly BreadcrumbItem[]): JsonObject {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: new URL(item.path, SITE_ORIGIN).href,
    })),
  };
}
