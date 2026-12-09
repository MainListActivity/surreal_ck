/**
 * 法律文本中的经营者信息。美国以老板个人身份经营（决策 O2），不设新主体。
 *
 * 值为 null 时页面显示 PENDING_MARKER；英文首页上线（ENGLISH_HOME_READY）后，
 * 构建门禁发现任何页面含该标记即失败，防止带着空白条款对外。
 */
export const PENDING_MARKER = "⟦TO BE FILLED⟧";

export interface Operator {
  /** 经营者法定姓名（个人独资）。 */
  readonly legalName: string | null;
  /** 对外商号。登记 Assumed Business Name 之前只作为产品名使用（决策 D19）。 */
  readonly tradeName: string;
  readonly location: string;
  /** 法律、隐私与退款请求的联系邮箱。 */
  readonly email: string | null;
  /** 托管版生产服务器所在国家 / 地区。 */
  readonly hostingCountry: string | null;
}

export const operator: Operator = {
  legalName: "Yuanxin Yang",
  tradeName: "Jiji Workspace",
  location: "Portland, Oregon, United States",
  email: "yyx1025988443@outlook.com",
  hostingCountry: "Phoenix, Arizona, United States",
};

export function filled(value: string | null): string {
  return value ?? PENDING_MARKER;
}

/** 法律文本版本：结账与交付授权时记录版本号与生效日期。 */
export const legalVersions = {
  terms: { sha256: "e37960e2cb1da456e91e24596a4d84a70167f4d8fadc2b418b45b66bf2ef0391", version: "2026-12-03", effective: "December 3, 2026" },
  privacy: { sha256: "6dee89d4d2f2508de25d2806beb7c507bd94b840a2947ef6a6b9d5b4caeb2ec7", version: "2026-12-03", effective: "December 3, 2026" },
  refunds: { sha256: "46029762677c00663a4140ae8dc5be36c7dd6171c08eba8beaf6b3711f2e9ee3", version: "2026-12-03", effective: "December 3, 2026" },
} as const;
