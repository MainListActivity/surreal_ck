// 营销站动态响应的 Report-Only CSP。必须与 marketing/public/_headers 中 Pages 静态响应保持一致。
export const MARKETING_CSP_REPORT_ONLY_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://cdn.paddle.com https://*.paddle.com https://public.profitwell.com https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://*.paddle.com",
  "font-src 'self' data:",
  "img-src 'self' data: https:",
  "connect-src 'self' https://l.maplayer.top https://cdn.paddle.com https://*.paddle.com https://checkout-service.paddle.com https://sandbox-checkout-service.paddle.com https://challenges.cloudflare.com https://cloudflareinsights.com",
  "frame-src https://challenges.cloudflare.com https://o.maplayer.top https://buy.paddle.com https://sandbox-buy.paddle.com https://checkout.paddle.com https://sandbox-checkout.paddle.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
] as const;

export const MARKETING_CSP_REPORT_ONLY = MARKETING_CSP_REPORT_ONLY_DIRECTIVES.join("; ");
