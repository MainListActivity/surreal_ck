/**
 * 结构化数据（JSON-LD）构建器。原则：
 * - FAQ 实体直接复用 i18n/help 的 helpFaq 正文。
 * - 不新增任何营销主张：name/description 复用页面上已有的表述。
 */
import { helpFaq } from "../i18n/help";
import { SITE_ORIGIN, type Locale } from "../i18n/locales";

type JsonObject = Record<string, unknown>;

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
