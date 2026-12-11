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
  kind: "authorize_iframe" | "token_exchange" | "token_exchange_status";
  detail: string;
  status?: number;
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
  state.navEvents.push({ t: iso(), url: initialUrl });

  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      state.navEvents.push({ t: iso(), url: frame.url() });
    }
  });

  page.on("websocket", (ws: WebSocket) => {
    const url = ws.url();
    state.wsEvents.push({ t: iso(), kind: "open", url });
    if (url.includes("data.maplayer.top") || url.includes("/rpc")) {
      state.mainWsOpen = true;
    }
    ws.on("framereceived", () => {
      framesThisMinute += 1;
    });
    ws.on("close", () => {
      state.wsEvents.push({ t: iso(), kind: "close", url });
      if (url.includes("data.maplayer.top") || url.includes("/rpc")) {
        state.mainWsOpen = false;
        state.mainWsCloseCount += 1;
      }
    });
    ws.on("socketerror", () => {
      state.wsEvents.push({ t: iso(), kind: "error", url });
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
  });
  page.on("response", (res) => {
    const url = res.url();
    if (url.includes("/api/auth/token") && res.request().method() === "POST") {
      state.renewEvents.push({
        t: iso(),
        kind: "token_exchange_status",
        detail: `换票响应 ${res.status()}`,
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
export async function sample(
  page: Page,
  state: ObserverState,
  opts: { editorProbe?: (() => Promise<boolean>) | null; note?: string } = {},
): Promise<SampleRecord> {
  const expiresAt = await page
    .evaluate(() => window.sessionStorage.getItem("oidc.exp"))
    .catch(() => null);
  const expMs = expiresAt ? Number(expiresAt) : null;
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
