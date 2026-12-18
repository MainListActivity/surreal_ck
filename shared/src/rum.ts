// RUM（真实用户性能采集）共享契约。
// 隐私硬约束（D54 后新任务授权）：payload 只含下列枚举字段——不设 cookie、
// 不存 IP、不存 UA 原文、不存任何用户/工作区标识、不做跨页会话关联。
// zod strict 模式保证任何多余字段在服务端被拒绝；CI 测试锁定字段清单。
import { z } from "zod";
import { RUM_LANGS, RUM_ROUTE_TEMPLATES } from "./rum-constants.js";

export { RUM_PATH, RUM_DEFAULT_SAMPLE_RATE } from "./rum-constants.js";
export const RUM_VERSION = 1 as const;

export const RUM_METRICS = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const;
export type RumMetric = (typeof RUM_METRICS)[number];

export const RUM_DEVICES = ["mobile", "desktop"] as const;
export const RUM_NETWORKS = ["slow-2g", "2g", "3g", "4g", "unknown"] as const;


const metricValue = z.number().min(0).max(600_000);

export const rumBeaconSchema = z
  .object({
    v: z.literal(RUM_VERSION),
    p: z.enum(RUM_ROUTE_TEMPLATES), // 页面路径模板（静态路由形态，不含任何标识参数）
    l: z.enum(RUM_LANGS), // 语言码（zh/en）
    t: z.enum(RUM_DEVICES),
    n: z.enum(RUM_NETWORKS),
    m: z
      .object({
        LCP: metricValue.optional(),
        INP: metricValue.optional(),
        CLS: metricValue.optional(),
        FCP: metricValue.optional(),
        TTFB: metricValue.optional(),
      })
      .strict(),
  })
  .strict();

export type RumBeacon = z.infer<typeof rumBeaconSchema>;

/** 国家码由服务端从 Cloudflare cf 对象补充，客户端不得上报。 */
export interface RumDataPoint {
  metric: RumMetric;
  value: number;
  path: string;
  lang: string;
  device: string;
  network: string;
  country: string;
}

export function expandBeacon(beacon: RumBeacon, country: string): RumDataPoint[] {
  const out: RumDataPoint[] = [];
  for (const metric of RUM_METRICS) {
    const value = beacon.m[metric];
    if (typeof value === "number" && Number.isFinite(value)) {
      out.push({
        metric,
        value,
        path: beacon.p,
        lang: beacon.l,
        device: beacon.t,
        network: beacon.n,
        country,
      });
    }
  }
  return out;
}

/** 隐私守卫：客户端上报允许出现的全部键（含嵌套）——测试锁定，新增字段必须过评审。 */
export const RUM_ALLOWED_PAYLOAD_KEYS = ["v", "p", "l", "t", "n", "m", "m.LCP", "m.INP", "m.CLS", "m.FCP", "m.TTFB"] as const;

// 独立于 Web Vitals。仅开放固定的指标/路径组合，不接受语言、设备或其他维度。
export const startupRoutes = {
  TOKEN_START: "/auth/callback",
  PICKER_READY: "/auth/callback",
  BOOK_COLD: "/w/:slug",
  BOOK_HOT: "/w/:slug",
  CELL_EDITABLE: "/w/:slug/wb/:workbookId",
} as const;
export type StartupMetric = keyof typeof startupRoutes;

export const startupBeaconSchema = z.object({
  metric: z.enum(Object.keys(startupRoutes) as [StartupMetric, ...StartupMetric[]]),
  value: metricValue.int(),
  path: z.enum(RUM_ROUTE_TEMPLATES),
  release: z.string().length(40).regex(/^[a-f0-9]{40}$/),
}).strict().refine(row => startupRoutes[row.metric] === row.path);
