// RUM 客户端：web-vitals 同口径采集 LCP/INP/CLS/FCP/TTFB，页面隐藏时 sendBeacon 上报。
// 隐私硬约束实现：
// - 尊重 DNT / GPC（客户端与服务端双重检查）
// - 客户端采样（默认 20%），每次页面加载独立随机，不做跨页关联
// - 不设 cookie、不读 UA 原文入库、不携带任何用户/工作区标识
// - payload 字段以 shared/rum.ts 的 RUM_ALLOWED_PAYLOAD_KEYS 为全集
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";
import { RUM_DEFAULT_SAMPLE_RATE, toRumRouteTemplate } from "./rum-constants.js";
import type { RumBeacon, RumMetric } from "./rum.js";

export interface RumClientOptions {
  endpoint: string;
  pathTemplate: string;
  lang: string;
  sampleRate?: number;
}

function privacyOptedOut(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (nav.doNotTrack === "1" || nav.doNotTrack === "yes") return true;
  if (nav.globalPrivacyControl === true) return true;
  return false;
}

function deviceType(): "mobile" | "desktop" {
  return window.innerWidth < 768 ? "mobile" : "desktop";
}

function networkType(): "slow-2g" | "2g" | "3g" | "4g" | "unknown" {
  const conn = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  const t = conn?.effectiveType;
  return t === "slow-2g" || t === "2g" || t === "3g" || t === "4g" ? t : "unknown";
}

export function initRum(options: RumClientOptions): void {
  try {
    if (privacyOptedOut()) return;
    const sampleRate = options.sampleRate ?? RUM_DEFAULT_SAMPLE_RATE;
    if (sampleRate <= 0 || Math.random() >= sampleRate) return;

    const values: Partial<Record<RumMetric, number>> = {};
    const record = (metric: RumMetric) => (entry: { value: number }) => {
      values[metric] = entry.value;
    };
    // reportAllChanges: true——持续记录中间值。生产实证：web-vitals 对 LCP/CLS/INP
    // 仅在页面隐藏时才终报，与 flush 的 visibilitychange 监听存在时序竞态，
    // 导致真实样本只有 FCP/TTFB 而缺 LCP/CLS/INP；持续上报使 flush 任意时刻都有最新值。
    onLCP(record("LCP"), { reportAllChanges: true });
    onINP(record("INP"), { reportAllChanges: true });
    onCLS(record("CLS"), { reportAllChanges: true });
    onFCP(record("FCP"), { reportAllChanges: false });
    onTTFB(record("TTFB"), { reportAllChanges: false });

    let sent = false;
    const flush = () => {
      if (sent) return;
      sent = true;
      const m: RumBeacon["m"] = {};
      for (const key of ["LCP", "INP", "CLS", "FCP", "TTFB"] as const) {
        const value = values[key];
        if (typeof value === "number" && Number.isFinite(value)) m[key] = value;
      }
      if (Object.keys(m).length === 0) return;
      const payload: RumBeacon = {
        v: 1,
        p: toRumRouteTemplate(options.pathTemplate),
        l: options.lang === "zh" ? "zh" : "en",
        t: deviceType(),
        n: networkType(),
        m,
      };
      const body = JSON.stringify(payload);
      // sendBeacon 使用 text/plain 保持 simple request（无 preflight）；
      // 失败静默——性能采集永远不得影响页面行为。
      const ok = navigator.sendBeacon(options.endpoint, new Blob([body], { type: "text/plain" }));
      if (!ok) {
        void fetch(options.endpoint, { method: "POST", body, mode: "no-cors", keepalive: true }).catch(() => undefined);
      }
    };
    addEventListener("pagehide", flush, { capture: true });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    }, { capture: true });
  } catch {
    // 采集器自身任何异常都不得外溢到页面
  }
}
