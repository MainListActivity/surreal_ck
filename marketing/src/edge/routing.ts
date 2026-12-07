/**
 * 营销站边缘路由规则（纯函数）：被 _worker.js 入口、构建门禁和测试共用。
 * Workers 运行时要求入口模块只导出处理函数，所以规则单独放在这里。
 */
import { isRegionId, REGION_COOKIE, regionOverrideFromCookie, resolveRegion, type RegionId } from "../regions/region";

export type CfRequest = Request & { readonly cf?: { readonly country?: string } };

/** 英文全球首页已上线（2026-12-03）：/ 为英文首页，首选中文的访客由 languageDecision 跳到 /zh/。 */
export const ENGLISH_HOME_READY = true;

const LEGACY_CHINESE_PATHS: Readonly<Record<string, string>> = {
  "/bankruptcy": "/zh/bankruptcy/",
  "/trial": "/zh/trial/",
  "/privacy": "/zh/privacy/",
  "/terms": "/zh/terms/",
};

export interface Redirect {
  readonly location: string;
  readonly status: 301 | 302;
}

/** 计算需要跳转的目标；保留查询串，便于来源统计参数不丢失。 */
export function redirectFor(pathname: string, search: string, englishHomeReady: boolean): Redirect | null {
  const trimmed = pathname.replace(/\/+$/u, "").replace(/\/index\.html$/u, "");
  const legacy = LEGACY_CHINESE_PATHS[trimmed];
  if (legacy) return { location: `${legacy}${search}`, status: 301 };
  if (!englishHomeReady && trimmed === "") return { location: `/zh/${search}`, status: 302 };
  return null;
}

/** 访客在中文页点 “English” 后记住的语言选择（严格必要的偏好，不用于追踪）。 */
export const LANGUAGE_COOKIE = "mp_lang";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

function preferenceCookie(name: string, value: string): string {
  return `${name}=${value}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; SameSite=Lax; Secure; HttpOnly`;
}

export interface LanguageDecision {
  /** 需要跳转到中文首页时的目标。 */
  readonly redirect: Redirect | null;
  /** 需要记住访客选择英文时的 Set-Cookie 值。 */
  readonly setCookie: string | null;
}

function cookieValue(cookieHeader: string | null | undefined, name: string): string | null {
  for (const part of (cookieHeader ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

/** Accept-Language 中权重最高的语言是否为中文。 */
export function prefersChinese(acceptLanguage: string | null | undefined): boolean {
  let best = { tag: "", q: -1 };
  for (const entry of (acceptLanguage ?? "").split(",")) {
    const [rawTag, ...params] = entry.trim().split(";");
    const tag = (rawTag ?? "").trim().toLowerCase();
    if (!tag || tag === "*") continue;
    const qParam = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (Number.isFinite(q) && q > best.q) best = { tag, q };
  }
  return best.tag === "zh" || best.tag.startsWith("zh-");
}

/**
 * 英文首页上线后，浏览器首选中文的访客访问 / 时跳到 /zh/，避免现有中国客户从书签进入英文页。
 * 带 ?lang=en（中文页的 English 链接）时不跳，并记住选择；已记住英文的访客也不跳。
 * 爬虫通常不带中文偏好，抓取到的仍是英文页。
 */
export function languageDecision(
  pathname: string,
  search: string,
  acceptLanguage: string | null | undefined,
  cookieHeader: string | null | undefined,
  englishHomeReady: boolean,
): LanguageDecision {
  const none: LanguageDecision = { redirect: null, setCookie: null };
  if (!englishHomeReady) return none;
  const trimmed = pathname.replace(/\/+$/u, "").replace(/\/index\.html$/u, "");
  if (trimmed !== "") return none;
  const params = new URLSearchParams(search);
  if (params.get("lang") === "en") {
    return { redirect: null, setCookie: preferenceCookie(LANGUAGE_COOKIE, "en") };
  }
  if (cookieValue(cookieHeader, LANGUAGE_COOKIE) === "en") return none;
  if (!prefersChinese(acceptLanguage)) return none;
  return { redirect: { location: `/zh/${search}`, status: 302 }, setCookie: null };
}

export function regionDecision(request: CfRequest, params: URLSearchParams): { region: RegionId; setCookie: string | null } {
  const region = params.get("region");
  if (isRegionId(region)) return { region, setCookie: preferenceCookie(REGION_COOKIE, region) };
  return {
    region: resolveRegion(request.cf?.country, regionOverrideFromCookie(request.headers.get("cookie"))),
    setCookie: null,
  };
}
