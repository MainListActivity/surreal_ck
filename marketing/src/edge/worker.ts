/**
 * 营销站边缘 Worker（Cloudflare Pages 高级模式，构建时打包为 dist/client/_worker.js）。
 *
 * 职责只有两件：
 * 1. 旧中文路径永久跳转到 /zh/；英文首页上线前，/ 临时跳转到 /zh/。
 * 2. 按访客国家与手动选择判定区域，写入 <html data-site-region>，页面据此显示
 *    对应区域的法律链接、币种和模块。
 *
 * 静态资源（/_astro/* 等）由 _routes.json 排除，不经过 Worker。
 * 注意：Workers 运行时只接受处理函数作为入口模块的导出，本文件只能有默认导出；
 * 规则放在 ./routing.ts。
 */
import { applySecurityHeaders } from "@surreal-ck/shared/security-headers";
import { ENGLISH_HOME_READY, languageDecision, redirectFor, regionDecision, type CfRequest } from "./routing";

interface ElementLike {
  setAttribute(name: string, value: string): void;
}

interface HTMLRewriterLike {
  on(selector: string, handlers: { element(element: ElementLike): void }): HTMLRewriterLike;
  transform(response: Response): Response;
}

// Cloudflare Workers 运行时提供的全局类，本包不引入整套 workers 类型。
declare const HTMLRewriter: { new (): HTMLRewriterLike };

interface Env {
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
}

const CSP_REPORT_ENDPOINT = "https://l.maplayer.top/api/public/csp-report";

// 先 Report-Only：覆盖 Turnstile、Paddle.js/Retain 与登录 iframe 的已知资源面，不阻断执行。
const MARKETING_CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.paddle.com https://*.paddle.com https://public.profitwell.com https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://*.paddle.com",
  "font-src 'self' data:",
  "img-src 'self' data: https:",
  "connect-src 'self' https://l.maplayer.top https://cdn.paddle.com https://*.paddle.com https://checkout-service.paddle.com https://sandbox-checkout-service.paddle.com https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com https://o.maplayer.top https://buy.paddle.com https://sandbox-buy.paddle.com https://checkout.paddle.com https://sandbox-checkout.paddle.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, { cspReportOnly: MARKETING_CSP_REPORT_ONLY, reportEndpoint: CSP_REPORT_ENDPOINT });
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const worker = {
  async fetch(request: CfRequest, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const redirect = redirectFor(url.pathname, url.search, ENGLISH_HOME_READY);
    if (redirect) return withSecurityHeaders(Response.redirect(new URL(redirect.location, url.origin).href, redirect.status));
    const language = languageDecision(url.pathname, url.search, request.headers.get("accept-language"), request.headers.get("cookie"), ENGLISH_HOME_READY);
    if (language.redirect) {
      const response = Response.redirect(new URL(language.redirect.location, url.origin).href, language.redirect.status);
      const headers = new Headers(response.headers);
      headers.set("vary", "accept-language, cookie");
      headers.set("cache-control", "private, no-cache");
      return withSecurityHeaders(new Response(null, { status: response.status, headers }));
    }

    const response = await env.ASSETS.fetch(request);
    if (!(response.headers.get("content-type") ?? "").includes("text/html")) return withSecurityHeaders(response);

    const { region, setCookie } = regionDecision(request, url.searchParams);
    const transformed = new HTMLRewriter()
      .on("html", { element(element) { element.setAttribute("data-site-region", region); } })
      .transform(response);
    // 同一 URL 按访客区域输出不同内容，浏览器缓存不能跨访客复用。
    const headers = new Headers(transformed.headers);
    headers.set("vary", "accept-language, cookie");
    headers.set("cache-control", "private, no-cache");
    if (language.setCookie) headers.append("set-cookie", language.setCookie);
    if (setCookie) headers.append("set-cookie", setCookie);
    return withSecurityHeaders(new Response(transformed.body, { status: transformed.status, statusText: transformed.statusText, headers }));
  },
};

export default worker;
