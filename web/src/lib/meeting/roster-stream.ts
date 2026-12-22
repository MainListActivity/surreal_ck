import { getWebRuntimeConfig } from "../../runtime-config";
import { meetingRuntime } from "../i18n/meeting-runtime";
import type { MeetingSfuCredentials } from "@surreal-ck/shared";
import {
  ROSTER_STREAM_AUTH_CLOSE, ROSTER_STREAM_HEARTBEAT_MS, type RosterStreamCommand, type RosterStreamMediaFrame,
} from "@surreal-ck/shared/roster-stream";
import { isTerminalPollingError } from "./adaptive-poller";
import { RosterRequestError } from "./roster";

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const CONNECT_TIMEOUT_MS = 8_000;
const HEARTBEAT_TIMEOUT_MS = ROSTER_STREAM_HEARTBEAT_MS * 2 + 10_000;

export function rosterStreamUrl(path: string, {
  origin = getWebRuntimeConfig()?.meetingStreamOrigin, pageOrigin = location.origin, meetingId, slot,
}: { origin?: string; pageOrigin?: string; meetingId?: string; slot?: string } = {}): URL {
  const url = new URL(origin?.trim() || pageOrigin);
  if (url.pathname !== "/" || url.username || url.password || url.search || url.hash) throw new Error(meetingRuntime().invalidOrigin);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && (url.protocol !== "ws:" || pageOrigin.startsWith("https:"))) {
    throw new Error(meetingRuntime().invalidProtocol);
  }
  const stream = new URL(path, url);
  if (meetingId) stream.searchParams.set("meeting", meetingId);
  if (slot) stream.searchParams.set("slot", slot);
  return stream;
}

export function rosterCookieOnStream(url: URL, pageOrigin = location.origin): boolean {
  return url.origin.replace(/^ws/u, "http") === pageOrigin;
}

type Snapshot = { type: "snapshot" };
type Options<T extends Snapshot> = {
  url: (signal: AbortSignal) => URL | Promise<URL>;
  onSnapshot: (frame: T) => boolean | void;
  onOnline: () => void;
  onFallback: () => void;
  onDenied: (error: unknown) => void;
};
type Socket = Pick<WebSocket, "onopen" | "onmessage" | "onerror" | "onclose" | "send" | "close" | "readyState">;
type Environment = {
  open: (url: URL) => Socket;
  timer: Pick<Window, "setTimeout" | "clearTimeout">;
};
type MediaRequest = {
  id: number;
  timer: number;
  resolve: (credentials: MeetingSfuCredentials) => void;
  reject: (cause: unknown) => void;
};

export type RosterStream = {
  readonly online: boolean;
  stop(): void;
  refresh(): void;
  renewMedia(consent: boolean): Promise<MeetingSfuCredentials>;
};

export function connectRosterStream<T extends Snapshot>(
  options: Options<T>,
  { open, timer }: Environment = { open: (url) => new WebSocket(url), timer: window },
): RosterStream {
  let socket: Socket | undefined;
  let stopped = false;
  let ready = false;
  let fallingBack = false;
  let attempt = 0;
  let retries = 0;
  let watchdog: number | undefined;
  let retryTimer: number | undefined;
  let mediaId = 0;
  let media: MediaRequest | undefined;
  let connecting: AbortController | undefined;

  function dropSocket() {
    attempt++;
    connecting?.abort();
    connecting = undefined;
    ready = false;
    timer.clearTimeout(watchdog);
    if (media) {
      timer.clearTimeout(media.timer);
      media.reject(new Error(meetingRuntime().disconnected));
      media = undefined;
    }
    if (!socket) return;
    const current = socket;
    socket = undefined;
    current.onopen = current.onmessage = current.onerror = current.onclose = null;
    if (current.readyState < 2) current.close();
  }

  function stop() {
    stopped = true;
    timer.clearTimeout(retryTimer);
    dropSocket();
  }

  function denied(cause: unknown) {
    stop();
    options.onDenied(cause);
  }

  function retry(opts?: { restart?: boolean }) {
    if (stopped) return;
    dropSocket();
    if (!fallingBack) {
      fallingBack = true;
      options.onFallback();
    }
    // 1012（service restart / 授权到期）：服务端主动关闭，立即重连换票据，不消耗退避阶梯。
    const delay = opts?.restart
      ? Math.floor(Math.random() * 250)
      : RETRY_DELAYS_MS[Math.min(retries++, RETRY_DELAYS_MS.length - 1)]!;
    retryTimer = timer.setTimeout(() => { void connect(); }, delay);
  }

  function watch(ms: number) {
    timer.clearTimeout(watchdog);
    watchdog = timer.setTimeout(retry, ms);
  }

  function send(command: RosterStreamCommand) {
    socket?.send(JSON.stringify(command));
  }

  function consume(raw: unknown) {
    if (typeof raw !== "string") return;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return; }
    if (typeof value !== "object" || value === null || !("type" in value)) return;
    if (value.type === "snapshot") {
      ready = true;
      retries = 0;
      watch(HEARTBEAT_TIMEOUT_MS);
      if (options.onSnapshot(value as T)) stop();
    } else if (ready && value.type === "ping") {
      watch(HEARTBEAT_TIMEOUT_MS);
    } else if (media && (value.type === "media" || value.type === "media-error")) {
      const reply = value as RosterStreamMediaFrame;
      if (reply.id !== media.id) return;
      const pending = media;
      media = undefined;
      timer.clearTimeout(pending.timer);
      if (reply.type === "media") pending.resolve(reply.credentials);
      else pending.reject(new RosterRequestError(reply.status, reply.message ?? meetingRuntime().mediaDenied, reply.code));
    }
  }

  async function connect() {
    if (stopped) return;
    const started = ++attempt;
    connecting = new AbortController();
    watch(CONNECT_TIMEOUT_MS);
    try {
      const url = await options.url(connecting.signal);
      if (started !== attempt) return;
      connecting = undefined;
      const current = socket = open(url);
      current.onopen = () => {
        if (current !== socket) return;
        fallingBack = false;
        options.onOnline();
      };
      current.onmessage = (event) => { if (current === socket) consume(event.data); };
      current.onerror = () => { if (current === socket) retry(); };
      current.onclose = ({ code }) => {
        if (current !== socket) return;
        const status = ([401, 403, 404] as const).find((status) => ROSTER_STREAM_AUTH_CLOSE[status] === code);
        if (status) denied(new RosterRequestError(status, meetingRuntime().expiredSession));
        else retry(code === 1012 ? { restart: true } : undefined);
      };
    } catch (cause) {
      if (started !== attempt) return;
      if (isTerminalPollingError(cause)) denied(cause);
      else retry();
    }
  }

  void connect();
  return {
    get online() { return socket?.readyState === 1; },
    stop,
    refresh() {
      if (ready && socket?.readyState === 1) send({ type: "refresh" });
    },
    renewMedia(consent) {
      if (!ready || socket?.readyState !== 1 || media) return Promise.reject(new Error(meetingRuntime().liveUnavailable));
      const id = ++mediaId;
      return new Promise((resolve, reject) => {
        const timeout = timer.setTimeout(() => {
          media = undefined;
          reject(new Error(meetingRuntime().mediaTimeout));
        }, CONNECT_TIMEOUT_MS);
        media = { id, timer: timeout, resolve, reject };
        try {
          send({ type: "renew-media", id, consent });
        } catch (cause) {
          timer.clearTimeout(timeout);
          media = undefined;
          reject(cause);
        }
      });
    },
  };
}
