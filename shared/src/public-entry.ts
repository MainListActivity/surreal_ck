export const PUBLIC_ACTION = {
  claims: "claims_portal",
  claimsWrite: "claims_write",
  roster: "roster_verify",
  guest: "meeting_guest",
  trial: "trial_request",
} as const;

export const TRIAL_PATH = "/api/public/trial-request";
export const CSP_REPORT_PATH = "/api/public/csp-report";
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
  if (path === CSP_REPORT_PATH) return { area: "csp-report", target: path } as const;
}

export function publicRateLimited(retryAfter = PUBLIC_LIMIT_SECONDS) {
  return Response.json({ error: { code: "public-rate-limited", message: "请求过于频繁，请稍后再试" } }, {
    status: 429,
    headers: { "cache-control": "no-store", "retry-after": String(retryAfter) },
  });
}
