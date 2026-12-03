/**
 * 区域（法域）配置。语言走 URL 路径，区域在边缘按访客国家判定，决定适用哪套
 * 法律文本、币种和可展示的模块。边缘 Worker 与页面共用本模块，保证两边判定一致。
 * 合同约束以结账时的账单国家为准，这里的判定只决定浏览时的默认展示。
 */

export const regionIds = ["us", "eu", "cn", "intl"] as const;
export type RegionId = (typeof regionIds)[number];

export type LegalSet = "us" | "eu" | "cn";

export interface RegionProfile {
  readonly id: RegionId;
  /** 适用的法律文本集合；intl 与 us 共用。 */
  readonly legalSet: LegalSet;
  readonly currency: "USD" | "EUR" | "CNY";
  readonly modules: {
    /** 中国破产专题：只对 cn 默认展示，/zh/ 下的页面对所有人可访问。 */
    readonly bankruptcyCn: boolean;
    /** 托管版：欧盟在指定 GDPR 第 27 条代表之前不销售（决策 D10）。 */
    readonly hosted: boolean;
    /** 私有云版（一键交付到客户自有云）。 */
    readonly privateCloud: boolean;
  };
  readonly supportTimezone: "America/Los_Angeles" | "Asia/Shanghai";
}

export const regionProfiles: Readonly<Record<RegionId, RegionProfile>> = {
  us: {
    id: "us",
    legalSet: "us",
    currency: "USD",
    modules: { bankruptcyCn: false, hosted: true, privateCloud: true },
    supportTimezone: "America/Los_Angeles",
  },
  eu: {
    id: "eu",
    legalSet: "eu",
    currency: "EUR",
    modules: { bankruptcyCn: false, hosted: false, privateCloud: true },
    supportTimezone: "America/Los_Angeles",
  },
  cn: {
    id: "cn",
    legalSet: "cn",
    currency: "CNY",
    modules: { bankruptcyCn: true, hosted: true, privateCloud: true },
    supportTimezone: "Asia/Shanghai",
  },
  intl: {
    id: "intl",
    legalSet: "us",
    currency: "USD",
    modules: { bankruptcyCn: false, hosted: true, privateCloud: true },
    supportTimezone: "America/Los_Angeles",
  },
};

/** 欧盟 / 欧洲经济区成员国，加上规则近似的英国、瑞士，统一按 GDPR 级别处理。 */
const EU_LIKE_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB", "CH",
]);

/** 访客手动选择的区域保存在这个 cookie（严格必要的偏好，不用于追踪）。 */
export const REGION_COOKIE = "mp_region";

export function isRegionId(value: string | null | undefined): value is RegionId {
  return typeof value === "string" && (regionIds as readonly string[]).includes(value);
}

export function regionForCountry(country: string | null | undefined): RegionId {
  const code = (country ?? "").trim().toUpperCase();
  if (code === "US") return "us";
  if (code === "CN") return "cn";
  if (EU_LIKE_COUNTRIES.has(code)) return "eu";
  return "intl";
}

/** 判定优先级：访客显式选择 > 边缘地理判定 > intl。 */
export function resolveRegion(country: string | null | undefined, override: string | null | undefined): RegionId {
  if (isRegionId(override)) return override;
  return regionForCountry(country);
}

/** 从 Cookie 请求头中读取区域偏好；值非法时视为未选择。 */
export function regionOverrideFromCookie(cookieHeader: string | null | undefined): RegionId | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== REGION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return isRegionId(value) ? value : null;
  }
  return null;
}
