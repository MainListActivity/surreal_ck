export const PUBLIC_ACTION = {
  claims: "claims_portal",
  claimsWrite: "claims_write",
  roster: "roster_verify",
  guest: "meeting_guest",
  trial: "trial_request",
} as const;

export const TRIAL_PATH = "/api/public/trial-request";
export const CSP_REPORT_PATH = "/api/public/csp-report";
export const CHECKOUT_LINK_STATUS_PATH = "/api/public/paddle-checkout-link-status";
/** 官网试用 / 早期体验申请可选的使用场景；前端表单与服务端校验共用。 */
export const TRIAL_SCENES = {
  zh: ["破产债权管理", "外部协作者门户", "保密日常协同", "债权人会议"],
  en: ["Private Cloud deployment", "Shared data workspace", "Meetings & transcription", "AI research assistant"],
} as const;
export const TRIAL_SCENE_VALUES = [...TRIAL_SCENES.zh, ...TRIAL_SCENES.en] as const;
export const ROSTER_VERIFY_PATH = "/api/meeting/roster/verify";
export const ROSTER_VERIFY_MAX_BYTES = 8192;
export const MEETING_GUEST_MAX_BYTES = 110_000;
export const ROSTER_VERIFY_DENIED = { code: "meeting-roster-denied", message: "无法验证参会凭证" } as const;
export const EDGE_IP_HEADER = "x-surreal-ck-client-ip";
export const PUBLIC_LIMIT_SECONDS = 60;

/**
 * Cloudflare 官方公开 Turnstile 测试 sitekey（仅用于本地/CI，严禁进入生产）。
 * 参考：https://developers.cloudflare.com/turnstile/troubleshooting/testing/
 */
export const CLOUDFLARE_TURNSTILE_TEST_SITEKEYS = [
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
] as const;

const CLOUDFLARE_TURNSTILE_TEST_KEY_SET = new Set<string>(CLOUDFLARE_TURNSTILE_TEST_SITEKEYS.map(value => value.toUpperCase()));

// 保留对官方 dummy secret 格式的拒绝规则；浏览器可导入的模块不保存这些值。
const CLOUDFLARE_TURNSTILE_TEST_KEY_RE = /^[123]x0{18,}(?:AA|AB|BB|FF)$/iu;

export function isCloudflareTurnstileTestKey(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return CLOUDFLARE_TURNSTILE_TEST_KEY_SET.has(trimmed.toUpperCase())
    || CLOUDFLARE_TURNSTILE_TEST_KEY_RE.test(trimmed);
}

/** 私有申报的客户文件只读挂载点；不接受可指向别的文件的环境变量。 */
export const PRIVATE_CLAIMS_TURNSTILE_DIR = "/etc/sck/claims-turnstile";

export function isPrivateClaimsTurnstileKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,256}$/u.test(value)
    && !isCloudflareTurnstileTestKey(value);
}

export function isPrivateClaimsTurnstileSiteKey(value: unknown): value is string {
  // Cloudflare's widget API limits its public identifier to 32 characters.
  return isPrivateClaimsTurnstileKey(value) && value.length <= 32;
}

export function publicEntry(path: string) {
  const claims = /^\/api\/claims-portal\/([^/]+)\/([^/]+)\//u.exec(path);
  if (claims) return { area: "claims", target: claims[2] ?? "" } as const;
  const observer = /^\/api\/observer-portal\/([^/]+)\/(session|snapshot)$/u.exec(path);
  if (observer) return { area: "observer", target: observer[1] ?? "" } as const;
  const announcements = /^\/api\/public\/announcements\/([^/]+)$/u.exec(path);
  if (announcements) return { area: "announcements", target: announcements[1] ?? "" } as const;
  if (path.startsWith("/api/meeting/roster/")) return { area: "roster", target: path } as const;
  if (path === "/api/meeting/v2/guest") return { area: "guest", target: path } as const;
  if (path === TRIAL_PATH) return { area: "trial", target: path } as const;
  if (path === CHECKOUT_LINK_STATUS_PATH) return { area: "checkout-link-status", target: path } as const;
  if (path === CSP_REPORT_PATH) return { area: "csp-report", target: path } as const;
}

export function publicRateLimited(retryAfter = PUBLIC_LIMIT_SECONDS) {
  return Response.json({ error: { code: "public-rate-limited", message: "请求过于频繁，请稍后再试" } }, {
    status: 429,
    headers: { "cache-control": "no-store", "retry-after": String(retryAfter) },
  });
}
