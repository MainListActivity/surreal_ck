// 同一份匿名文档路由契约用于本地真实 Wrangler Pages 与正式域名。
// 只 GET 文档，不跟跳转、不执行 JS，不含真实邀请或 OAuth code。
export const APP_ORIGIN = "https://l.maplayer.top";
export const STATUS_ORIGIN = "https://status.maplayer.top";
const sample = "/claims/qa-release-route/known-non-credential";
export const PAGE_ROUTES = Object.freeze([
  { id: "claims", site: "app", path: sample, surface: "claims" },
  { id: "claims-trailing-lang", site: "app", path: sample + "/?lang=en", surface: "claims" },
  { id: "meeting-roster", site: "app", path: "/meeting/roster", surface: "app" },
  { id: "meeting-guest", site: "app", path: "/meeting/guest", surface: "app" },
  { id: "login-callback", site: "app", path: "/auth/callback", surface: "app" },
  { id: "home", site: "app", path: "/", surface: "app" },
  { id: "status-home", site: "status", path: "/", surface: "status" },
].map(route => Object.freeze(route)));
const requestTimeout = 10_000;

export async function textWithin(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let count = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      count += value.byteLength;
      if (count > limit) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function docSurface(html) {
  if (/\bid="claim-start"/u.test(html) && /\bdata-claim-identity="name"/u.test(html)
    && /\bdata-claim-identity="code"/u.test(html)) return "claims";
  // 首页、登录回调、名册与来宾会议有各自客户端路由，但其 HTTP 文档由
  // 同一个 Vite SPA 壳提供。必须有主入口和应用壳，不能用任意 200 兜底。
  if (/\bid="app"/u.test(html) && /\bsrc="\/assets\/main-[\w-]+\.js"/u.test(html)
    && /<title>(?:吉吉|Jiji)<\/title>/u.test(html)) return "app";
  if (/<title>吉吉 · 服务公告 \| Jiji service notices<\/title>/u.test(html)
    && /<h1>服务公告\s*<span lang="en">Service notices<\/span><\/h1>/u.test(html)) return "status";
  return "unknown";
}

const unstableStatus = status => status >= 500 || [403, 408, 425, 429].includes(status);
const req = deadline => ({
  redirect: "manual",
  cache: "no-store",
  headers: { "Cache-Control": "no-cache", Accept: "text/html", "User-Agent": "sck-pages-release SckSynth/1" },
  signal: deadline ? AbortSignal.any([deadline, AbortSignal.timeout(requestTimeout)])
    : AbortSignal.timeout(requestTimeout),
});

export async function checkRoute(route, origin, { claimsMode = "claims", fetchImpl = fetch, deadline } = {}) {
  const { id, site } = route;
  try {
    const response = await fetchImpl(new URL(route.path, origin), req(deadline));
    const status = response.status;
    const result = (kind, reason) => ({ id, site, kind, reason, status });
    if (unstableStatus(status) || response.headers.has("cf-mitigated")) {
      await response.body?.cancel().catch(() => undefined);
      return result("unavailable", "http_unavailable");
    }
    if ((status >= 300 && status < 400) || response.headers.has("location")) {
      await response.body?.cancel().catch(() => undefined);
      return result("regression", "redirect");
    }
    if (status !== 200 || !/^text\/html(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => undefined);
      return result("regression", status === 200 ? "not_html" : "unexpected_status");
    }
    const html = await textWithin(response, 256 * 1024);
    if (html === null) return result("regression", "body_too_large");
    const surface = docSurface(html);
    const expected = route.surface === "claims" ? claimsMode : route.surface;
    const matches = expected === "compatible" ? ["app", "claims"].includes(surface) : surface === expected;
    return matches ? { ...result("ok", "matched"), surface } : result("regression", "wrong_document");
  } catch {
    // DNS/TLS/传输中断或超时不是已经确认的路由回归。
    return { id, site, kind: "unavailable", reason: "transport" };
  }
}

export async function checkRoutes({ app, status, claimsMode, fetchImpl = fetch, deadline }) {
  const origins = { app, status };
  return Promise.all(PAGE_ROUTES.filter(r => origins[r.site])
    .map(r => checkRoute(r, origins[r.site], { claimsMode, fetchImpl, deadline })));
}

export function logRoutes(phase, results) {
  for (const { id, kind, status, reason } of results) {
    console.log(`pages_route phase=${phase} route=${id} kind=${kind} http=${status ?? "-"} reason=${reason}`);
  }
}
