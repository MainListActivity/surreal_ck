/**
 * 营销站边缘路由规则（纯函数）：被 _worker.js 入口、构建门禁和测试共用。
 * Workers 运行时要求入口模块只导出处理函数，所以规则单独放在这里。
 */
import { regionOverrideFromCookie, resolveRegion, type RegionId } from "../regions/region";

export type CfRequest = Request & { readonly cf?: { readonly country?: string } };

/** 英文全球首页上线（营销站工单 02）后改为 true，/ 不再跳转。 */
export const ENGLISH_HOME_READY = false;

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

export function requestRegion(request: CfRequest): RegionId {
  return resolveRegion(request.cf?.country, regionOverrideFromCookie(request.headers.get("cookie")));
}
