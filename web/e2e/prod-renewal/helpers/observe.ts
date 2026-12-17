import type { Page, WebSocket } from "@playwright/test";
import { appendFileSync, writeFileSync } from "node:fs";

// 续期验收外部观察器：不改应用代码，纯网络/导航/DOM 采样取证。
// 证据全部落 JSONL（结构化、无凭证）+ 关键节点截图（spec 控制）。

export interface WsEvent {
  t: string;
  kind: "open" | "close" | "error";
  url: string;
}

export interface NavEvent {
  t: string;
  url: string;
}

export interface RenewEvent {
  t: string;
  kind:
    | "authorize_iframe"
    | "authorize_status"
    | "silent_callback"
    | "token_exchange"
    | "token_exchange_status"
    | "renew_scope"
    | "renew_scope_status";
  detail: string;
  status?: number;
  outcome?: "code" | "error" | "unknown";
  errorType?: string;
}


// 成功/失败截图与失败自动截图都不许带账号邮箱。与 prod-qa 巡检同法：
// 反转后传入 init script，trace 元数据里也不出现连续明文。
export async function installEmailMask(page: Page, email: string): Promise<void> {
  const reversed = (value: string) => [...value].reverse().join("");
  await page.context().addInitScript(
    ({ fullRev, localRev }: { fullRev: string; localRev: string }) => {
      const unreverse = (value: string) => [...value].reverse().join("");
      const full = unreverse(fullRev);
      const local = unreverse(localRev);
      const MASK = "qa-renewal·已打码";
      const scrub = (root: Node) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        let node = walker.nextNode();
        while (node) {
          nodes.push(node as Text);
          node = walker.nextNode();
        }
        for (const text of nodes) {
          if (text.data.includes(full) || text.data.includes(local)) {
            text.data = text.data.split(full).join(MASK).split(local).join(MASK);
          }
        }
      };
      const install = () => {
        scrub(document.documentElement);
        new MutationObserver((mutations) => {
          for (const mutation of mutations) for (const added of Array.from(mutation.addedNodes)) scrub(added);
        }).observe(document.documentElement, { childList: true, subtree: true });
      };
      if (document.documentElement) install();
      else document.addEventListener("DOMContentLoaded", install, { once: true });
    },
    { fullRev: reversed(email), localRev: reversed(email.split("@")[0] ?? email) },
  );
}

export interface ObserverState {
  wsEvents: WsEvent[];
  navEvents: NavEvent[];
  renewEvents: RenewEvent[];
  consoleErrors: string[];
  // 主数据 WSS（data.maplayer.top）当前是否在线
  mainWsOpen: boolean;
  mainWsCloseCount: number;
  framesReceivedPerMinute: number[];
  startedAt: number;
}

function iso(): string {
  return new Date().toISOString();
}

// URL 证据只保留 origin+pathname+query 键名：auth callback 的 code/state、
// 会议/stream ticket 都是一次性或短寿命凭据，绝不能进 JSONL/artifact。
function safeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const keys = [...new Set(url.searchParams.keys())].sort();
    return `${url.origin}${url.pathname}${keys.length ? `?keys=${keys.join(",")}` : ""}`;
  } catch {
    return raw.split("?")[0] ?? "";
  }
}

// 给 page 挂上全量观察。返回 state 引用（随事件实时更新）。
export function attachObserver(page: Page): ObserverState {
  const state: ObserverState = {
    wsEvents: [],
    navEvents: [],
    renewEvents: [],
    consoleErrors: [],
    mainWsOpen: false,
    mainWsCloseCount: 0,
    framesReceivedPerMinute: [],
    startedAt: Date.now(),
  };
  let framesThisMinute = 0;
  setInterval(() => {
    state.framesReceivedPerMinute.push(framesThisMinute);
    framesThisMinute = 0;
  }, 60_000).unref();

  const initialUrl = page.url();
  state.navEvents.push({ t: iso(), url: safeUrl(initialUrl) });

  page.on("framenavigated", (frame) => {
    const frameUrl = frame.url();
    if (frame === page.mainFrame()) {
      state.navEvents.push({ t: iso(), url: safeUrl(frameUrl) });
      return;
    }
    if (!frameUrl.includes("/silent-callback")) return;
    let outcome: "code" | "error" | "unknown" = "unknown";
    let errorType: string | undefined;
    try {
      const parsed = new URL(frameUrl);
      const error = parsed.searchParams.get("error");
      if (error && /^[a-z_]+$/u.test(error)) {
        outcome = "error";
        errorType = error;
      } else if (parsed.searchParams.has("code")) {
        outcome = "code";
      }
    } catch {
      outcome = "unknown";
    }
    state.renewEvents.push({
      t: iso(),
      kind: "silent_callback",
      detail: `静默回调 ${outcome}${errorType ? ` ${errorType}` : ""}`,
      outcome,
      ...(errorType ? { errorType } : {}),
    });
  });

  page.on("websocket", (ws: WebSocket) => {
    const url = ws.url();
    state.wsEvents.push({ t: iso(), kind: "open", url: safeUrl(url) });
    if (url.includes("data.maplayer.top") || url.includes("/rpc")) {
      state.mainWsOpen = true;
    }
    ws.on("framereceived", () => {
      framesThisMinute += 1;
    });
    ws.on("close", () => {
      state.wsEvents.push({ t: iso(), kind: "close", url: safeUrl(url) });
      if (url.includes("data.maplayer.top") || url.includes("/rpc")) {
        state.mainWsOpen = false;
        state.mainWsCloseCount += 1;
      }
    });
    ws.on("socketerror", () => {
      state.wsEvents.push({ t: iso(), kind: "error", url: safeUrl(url) });
    });
  });

  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("o.maplayer.top") && url.includes("authorize") && url.includes("prompt=none")) {
      state.renewEvents.push({ t: iso(), kind: "authorize_iframe", detail: "静默授权请求（prompt=none iframe）" });
    }
    if (url.includes("/api/auth/token") && req.method() === "POST") {
      state.renewEvents.push({ t: iso(), kind: "token_exchange", detail: "授权码换票" });
    }
    if (url.includes("/api/session/renew-scope") && req.method() === "POST") {
      state.renewEvents.push({ t: iso(), kind: "renew_scope", detail: "候选票按当前工作区重签" });
    }
  });
  page.on("response", (res) => {
    const url = res.url();
    if (
      (url.includes("o.maplayer.top") || url.includes("auth.maplayer.top"))
      && url.includes("authorize")
      && url.includes("prompt=none")
    ) {
      state.renewEvents.push({
        t: iso(),
        kind: "authorize_status",
        detail: `静默授权响应 ${res.status()}`,
        status: res.status(),
      });
    }
    if (url.includes("/api/auth/token") && res.request().method() === "POST") {
      state.renewEvents.push({
        t: iso(),
        kind: "token_exchange_status",
        detail: `换票响应 ${res.status()}`,
        status: res.status(),
      });
    }
    if (url.includes("/api/session/renew-scope") && res.request().method() === "POST") {
      state.renewEvents.push({
        t: iso(),
        kind: "renew_scope_status",
        detail: `工作区重签响应 ${res.status()}`,
        status: res.status(),
      });
    }
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") state.consoleErrors.push(msg.text().slice(0, 300));
  });
  page.on("pageerror", (err) => state.consoleErrors.push(String(err).slice(0, 300)));

  return state;
}

export interface SampleRecord {
  t: string;
  elapsedMin: number;
  url: string;
  expiresAtIso: string | null;
  secondsToExpiry: number | null;
  mainWsOpen: boolean;
  mainWsCloseCount: number;
  renewCount: number;
  editorIntact: boolean | null;
  note?: string;
}

// 采样一次当前状态。editorProbe 为 null 表示本轮不查编辑器。
// sessionStorage 的 oidc.exp 是 Unix 秒（web/src/lib/auth.ts 的持久化契约），不是毫秒。
export async function readStoredExpiryMs(page: Page): Promise<number | null> {
  const raw = await page.evaluate(() => window.sessionStorage.getItem("oidc.exp")).catch(() => null);
  if (typeof raw !== "string" || raw.length === 0) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

export async function sample(
  page: Page,
  state: ObserverState,
  opts: { editorProbe?: (() => Promise<boolean>) | null; note?: string } = {},
): Promise<SampleRecord> {
  const expMs = await readStoredExpiryMs(page);
  const rec: SampleRecord = {
    t: iso(),
    elapsedMin: Math.round(((Date.now() - state.startedAt) / 60_000) * 10) / 10,
    url: page.url().split("?")[0] ?? "",
    expiresAtIso: expMs ? new Date(expMs).toISOString() : null,
    secondsToExpiry: expMs ? Math.round((expMs - Date.now()) / 1000) : null,
    mainWsOpen: state.mainWsOpen,
    mainWsCloseCount: state.mainWsCloseCount,
    renewCount: state.renewEvents.filter((e) => e.kind === "authorize_iframe").length,
    editorIntact: opts.editorProbe ? await opts.editorProbe().catch(() => null) : null,
    ...(opts.note ? { note: opts.note } : {}),
  };
  return rec;
}

// 采样序列与事件落地 JSONL——报告取证的一手数据。
export function flushEvidence(dir: string, name: string, state: ObserverState, samples: SampleRecord[]): void {
  writeFileSync(
    `${dir}/${name}-events.json`,
    JSON.stringify(
      {
        wsEvents: state.wsEvents,
        navEvents: state.navEvents,
        renewEvents: state.renewEvents,
        framesReceivedPerMinute: state.framesReceivedPerMinute,
        consoleErrorCount: state.consoleErrors.length,
      },
      null,
      2,
    ),
    "utf8",
  );
  appendFileSync(
    `${dir}/${name}-samples.jsonl`,
    samples.map((s) => JSON.stringify(s)).join("\n") + "\n",
    "utf8",
  );
}
