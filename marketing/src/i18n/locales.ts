/**
 * 语言走 URL 路径：英文为全球默认语言（无前缀，x-default），中文在 /zh/ 下。
 * 新增语言时在这里登记，并在页面中通过 alternates 声明对应版本。
 */

export const locales = ["en", "zh"] as const;
export type Locale = (typeof locales)[number];

export const defaultLocale: Locale = "en";

/** 生产站点域名：canonical、hreflang 和分享图都必须用绝对地址。 */
export const SITE_ORIGIN = "https://www.maplayer.top";

const htmlLangByLocale: Readonly<Record<Locale, string>> = { en: "en", zh: "zh-Hans" };
const ogLocaleByLocale: Readonly<Record<Locale, string>> = { en: "en_US", zh: "zh_CN" };

export function htmlLang(locale: Locale): string {
  return htmlLangByLocale[locale];
}

export function ogLocale(locale: Locale): string {
  return ogLocaleByLocale[locale];
}

/** 页面在各语言下的路径（以 / 开头、以 / 结尾）。只声明真实存在的版本。 */
export type Alternates = Partial<Record<Locale, string>>;

export interface HreflangLink {
  readonly hreflang: string;
  readonly href: string;
}

/** 生成 hreflang 列表；英文版存在时同时作为 x-default。 */
export function hreflangLinks(alternates: Alternates): HreflangLink[] {
  const links: HreflangLink[] = [];
  for (const locale of locales) {
    const path = alternates[locale];
    if (path) links.push({ hreflang: htmlLang(locale), href: new URL(path, SITE_ORIGIN).href });
  }
  // x-default：英文存在时指英文；单语言页（如 /zh/bankruptcy/）指其唯一版本，
  // 与 sitemap 的 xhtml:link 保持同一口径（CI 会核对一致性）。
  const fallback = alternates[defaultLocale] ?? alternates[locales.find((locale) => alternates[locale]) ?? defaultLocale];
  if (fallback) links.push({ hreflang: "x-default", href: new URL(fallback, SITE_ORIGIN).href });
  return links;
}
