// 浏览器错误采集客户端：未捕获异常、未处理 Promise 拒绝、资源加载失败、分包加载失败。
// 隐私硬约束实现（与 rum-client 同级）：
// - 尊重 DNT / GPC；- 采样可配；- 单会话（页面级）限流：总量上限 + 同指纹上限；
// - 消息与帧先经 scrubErrorText/topFrame 脱敏才允许离开浏览器；
// - 不设 cookie、不带标识、不做跨页关联；任何自身异常不得外溢。
import type { RumRouteTemplate } from "./rum-constants.js";
import { RUM_ERROR_VERSION, scrubErrorText, topFrame, workspaceEntryFailures } from "./rum-error-core.js";
import type { RumErrorKind } from "./rum-error-core.js";

export interface RumErrorClientOptions {
  endpoint: string;
  pathTemplate: RumRouteTemplate;
  lang: string;
  releaseSha?: () => string | undefined;
  sampleRate?: number;
  maxPerSession?: number;
  maxPerFingerprint?: number;
}

function privacyOptedOut(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (nav.doNotTrack === "1" || nav.doNotTrack === "yes") return true;
  if (nav.globalPrivacyControl === true) return true;
  return false;
}

const CHUNK_RE = /dynamically imported module|ChunkLoadError|Loading chunk \S+ failed|error loading dynamically imported module/i;

export function initRumError(options: RumErrorClientOptions): void {
  try {
    if (privacyOptedOut()) return;
    const sampleRate = options.sampleRate ?? 1;
    if (sampleRate <= 0 || Math.random() >= sampleRate) return;
    const maxTotal = options.maxPerSession ?? 8;
    const maxPerFp = options.maxPerFingerprint ?? 3;
    let sentTotal = 0;
    const perFp = new Map<string, number>();

    const report = (kind: RumErrorKind, rawMsg: string, rawFrame?: string) => {
      try {
        if (sentTotal >= maxTotal) return;
        const msg = scrubErrorText(rawMsg);
        if (!msg) return;
        const fr = rawFrame ? rawFrame.slice(0, 200) : undefined;
        const fpKey = `${kind}|${msg}|${fr ?? ""}`;
        const seen = perFp.get(fpKey) ?? 0;
        if (seen >= maxPerFp) return;
        perFp.set(fpKey, seen + 1);
        sentTotal += 1;
        const payload: Record<string, unknown> = {
          v: RUM_ERROR_VERSION,
          k: kind,
          msg,
          p: options.pathTemplate,
          l: options.lang === "zh" ? "zh" : "en",
        };
        if (fr) payload.fr = fr;
        const sha = options.releaseSha?.();
        if (sha && /^[a-f0-9]{7,40}$/.test(sha)) payload.r = sha;
        const body = JSON.stringify(payload);
        const ok = navigator.sendBeacon(options.endpoint, new Blob([body], { type: "text/plain" }));
        if (!ok) {
          void fetch(options.endpoint, { method: "POST", body, mode: "no-cors", keepalive: true }).catch(() => undefined);
        }
      } catch {
        // 单条上报失败不得影响后续与页面
      }
    };

    workspaceEntryFailures.install(category => report("error", "workspace-entry:" + category));

    window.addEventListener("error", (event) => {
      try {
        // 资源加载失败：capture 阶段 target 为元素（script/link/img 等），error 事件不冒泡
        const target = event.target as (EventTarget & { tagName?: string; src?: string; href?: string }) | null;
        if (target && target !== window && (target.tagName === "SCRIPT" || target.tagName === "LINK")) {
          const src = target.src ?? target.href ?? "";
          // 只上报同源与站点域资源，第三方 noise 不进聚合
          if (src.startsWith(window.location.origin) || src.includes("maplayer.top")) {
            const isChunk = /\/assets\/.+\.js$/.test(src.split("?")[0] ?? "");
            report(isChunk ? "chunkload" : "resource", `资源加载失败 ${target.tagName} ${src.split("?")[0]?.split("/").slice(-2).join("/") ?? ""}`);
          }
          return;
        }
        const message = typeof event.message === "string" ? event.message : "unknown error";
        const kind: RumErrorKind = CHUNK_RE.test(message) ? "chunkload" : "error";
        const err = (event as ErrorEvent).error as { stack?: string } | undefined;
        report(kind, message, topFrame(err?.stack) ?? scrubFrameFromEvent(event));
      } catch {
        // 采集器自身异常不得外溢
      }
    }, { capture: true });

    window.addEventListener("unhandledrejection", (event) => {
      try {
        const reason = event.reason as { message?: string; stack?: string } | string | undefined;
        const raw = typeof reason === "string" ? reason : reason?.message ?? "unhandled rejection";
        report(CHUNK_RE.test(raw) ? "chunkload" : "unhandledrejection", raw, topFrame(typeof reason === "object" ? reason?.stack : undefined));
      } catch {
        // 同上
      }
    });
  } catch {
    // init 自身异常不得外溢到页面
  }
}

function scrubFrameFromEvent(event: ErrorEvent): string | undefined {
  if (!event.filename) return undefined;
  const file = event.filename.split("?")[0]?.split("/").slice(-2).join("/");
  if (!file) return undefined;
  return `${file}:${event.lineno ?? 0}:${event.colno ?? 0}`.slice(0, 200);
}
