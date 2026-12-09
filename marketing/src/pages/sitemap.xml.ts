import type { APIRoute } from "astro";
import { ENGLISH_HOME_READY } from "../edge/routing";
import { htmlLang, SITE_ORIGIN, type Locale } from "../i18n/locales";

/**
 * 站点地图：仅收录可索引页（noindex 的结账成功页不在列）。
 * 每个 <url> 带 lastmod（构建时间）与 xhtml:link 语言互指——与页内 hreflang 同一套 alternates 表。
 * 新增页面时在 PAIRS / ZH_ONLY / EN_ONLY 登记，CI 会用构建产物核对一致性。
 */
interface PageEntry {
  readonly alternates: Partial<Record<Locale, string>>;
}

const PAIRS: readonly { en: string; zh: string }[] = [
  { en: "/", zh: "/zh/" },
  { en: "/help/", zh: "/zh/help/" },
  { en: "/early-access/", zh: "/zh/trial/" },
  { en: "/pricing/", zh: "/zh/pricing/" },
  { en: "/legal/terms/", zh: "/zh/terms/" },
  { en: "/legal/privacy/", zh: "/zh/privacy/" },
];
const ZH_ONLY: readonly string[] = ["/zh/bankruptcy/"];
const EN_ONLY: readonly string[] = ["/legal/refunds/"];

function entries(): readonly PageEntry[] {
  const paired = PAIRS.map(({ en, zh }) => ({ alternates: ENGLISH_HOME_READY ? { en, zh } : { zh } }));
  return [
    ...(ENGLISH_HOME_READY ? paired : paired.map(({ alternates }) => ({ alternates: { zh: alternates.zh } }))),
    ...ZH_ONLY.map((zh) => ({ alternates: { zh } })),
    ...(ENGLISH_HOME_READY ? EN_ONLY.map((en) => ({ alternates: { en } })) : []),
  ];
}

function renderUrl(entry: PageEntry, path: string, lastmod: string): string {
  const links = (Object.entries(entry.alternates) as [Locale, string][])
    .map(([locale, alt]) => `    <xhtml:link rel="alternate" hreflang="${htmlLang(locale)}" href="${new URL(alt, SITE_ORIGIN).href}"/>`);
  const fallback = entry.alternates.en ?? entry.alternates.zh;
  if (fallback) links.push(`    <xhtml:link rel="alternate" hreflang="x-default" href="${new URL(fallback, SITE_ORIGIN).href}"/>`);
  return [
    "  <url>",
    `    <loc>${new URL(path, SITE_ORIGIN).href}</loc>`,
    `    <lastmod>${lastmod}</lastmod>`,
    ...links,
    "  </url>",
  ].join("\n");
}

export const GET: APIRoute = () => {
  const lastmod = new Date().toISOString().slice(0, 10);
  const urls = entries().flatMap((entry) =>
    (Object.values(entry.alternates) as string[]).map((path) => renderUrl(entry, path, lastmod)));
  return new Response([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n"), { headers: { "content-type": "application/xml; charset=utf-8" } });
};
