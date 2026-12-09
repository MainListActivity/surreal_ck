import type { ServerWebSocket } from "bun";
import type { WSEvents, WSContext } from "hono/ws";
import type { MeetingSfuCredentials } from "@surreal-ck/shared";
import {
  ROSTER_STREAM_AUTH_CLOSE, ROSTER_STREAM_HEARTBEAT_MS, type RosterStreamMediaFrame,
} from "@surreal-ck/shared/roster-stream";
import { z } from "zod";
import { HttpError } from "../http-error";
import { generateToken } from "../secure-token";
import { registerStreamClose } from "../stream-restart";

type Scope = { database: string; meetingId: string };
type Subscriber = Scope & ({ role: "admin" } | { role: "creditor"; passId: string });
type Audience = "admin" | "all" | { targetPassId: string };
type Listener = { subscriber: Subscriber; refresh: () => void };
const scopeKey = ({ database, meetingId }: Scope) => JSON.stringify([database, meetingId]);

export class RosterMeetingEvents {
  private readonly meetings = new Map<string, Set<Listener>>();

  subscribe(subscriber: Subscriber, refresh: () => void) {
    const key = scopeKey(subscriber);
    const listeners = this.meetings.get(key) ?? new Set<Listener>();
    this.meetings.set(key, listeners);
    const listener = { subscriber, refresh };
    listeners.add(listener);
    return () => {
      if (listeners.delete(listener) && listeners.size === 0) this.meetings.delete(key);
    };
  }

  publish(database: string, meetingId: string, audience: Audience) {
    const listeners = this.meetings.get(scopeKey({ database, meetingId }));
    for (const { subscriber, refresh } of listeners ?? []) {
      if (subscriber.role === "admin" || audience === "all"
        || (typeof audience === "object" && subscriber.passId === audience.targetPassId)) refresh();
    }
  }
}

const TOKEN_TTL_SEC = 60;
const TOKEN_TTL_MS = TOKEN_TTL_SEC * 1000;
const MAX_TOKENS = 20_000;

export class RosterStreamTokens<T extends Subscriber> {
  private readonly tokens = new Map<string, { binding: T; expiresAt: number }>();
  private cleaner?: ReturnType<typeof setInterval>;

  constructor(private readonly now = Date.now) {}

  issue(binding: T) {
    if (this.tokens.size >= MAX_TOKENS) {
      this.sweep();
      if (this.tokens.size >= MAX_TOKENS) throw new HttpError(503, "meeting-roster-stream-busy", "实时会议连接暂不可用");
    }
    const streamToken = generateToken();
    this.tokens.set(streamToken, { binding, expiresAt: this.now() + TOKEN_TTL_MS });
    this.cleaner ??= setInterval(() => this.sweep(), TOKEN_TTL_MS).unref();
    return { streamToken, expiresInSec: TOKEN_TTL_SEC };
  }

  redeem(token: string | undefined, matches: (binding: T) => boolean): T | undefined {
    if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return;
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.expiresAt <= this.now()) { this.tokens.delete(token); return; }
    if (!matches(entry.binding)) return;
    this.tokens.delete(token);
    return entry.binding;
  }

  private sweep() {
    const now = this.now();
    for (const [token, { expiresAt }] of this.tokens) {
      if (expiresAt <= now) this.tokens.delete(token);
    }
    if (this.tokens.size === 0) {
      clearInterval(this.cleaner);
      this.cleaner = undefined;
    }
  }
}

const commandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("refresh") }),
  z.strictObject({ type: z.literal("renew-media"), id: z.number().int().nonnegative(), consent: z.boolean() }),
]);
const DEBOUNCE_MS = 200;
const MAX_TIMER_MS = 2_147_483_647;

type StreamOptions = {
  events: RosterMeetingEvents;
  subscriber: Subscriber;
  authorize?: () => Promise<void>;
  authExpiresAt?: number;
  snapshot: () => Promise<{ frame: { type: "snapshot" }; terminal: boolean; refreshAt?: number }>;
  credentials?: (consent: boolean) => Promise<MeetingSfuCredentials>;
};

export function rosterStream({ events, subscriber, authorize, authExpiresAt, snapshot, credentials }: StreamOptions): WSEvents<ServerWebSocket> {
  let socket: WSContext<ServerWebSocket>;
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  let reading = false;
  let dirty = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let authTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRefresh = -Infinity;
  let lastRenewal = -Infinity;
  let renewing = false;

  let unregisterRestart: (() => void) | undefined;

  function cleanup() {
    closed = true;
    unsubscribe?.();
    unregisterRestart?.();
    unregisterRestart = undefined;
    clearTimeout(refreshTimer);
    clearTimeout(deadlineTimer);
    clearTimeout(authTimer);
    clearInterval(heartbeat);
  }

  function close(code: number) {
    cleanup();
    socket.close(code);
  }

  function send(frame: object) {
    if (closed) return;
    // 限制慢客户端积压。重连会重新取得完整快照。
    if (socket.raw!.send(JSON.stringify(frame)) <= 0) close(1013);
  }

  function fail(cause: unknown) {
    if (closed) return;
    if (authExpiresAt !== undefined && authExpiresAt <= Date.now()) { close(1012); return; }
    const status = cause instanceof HttpError ? cause.status : 500;
    close(status === 401 || status === 403 || status === 404 ? ROSTER_STREAM_AUTH_CLOSE[status] : 1011);
  }

  function schedule() {
    if (closed) return;
    dirty = true;
    if (reading || refreshTimer !== undefined) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void read();
    }, DEBOUNCE_MS).unref();
  }

  async function read() {
    dirty = false;
    reading = true;
    clearTimeout(deadlineTimer);
    try {
      await authorize?.();
      if (closed) return;
      const { frame, terminal, refreshAt } = await snapshot();
      if (closed) return;
      send(frame);
      if (closed) return;
      if (terminal) { close(1000); return; }
      if (refreshAt !== undefined) {
        const delay = Math.min(MAX_TIMER_MS, Math.max(0, refreshAt - Date.now()));
        deadlineTimer = setTimeout(schedule, delay).unref();
      }
      heartbeat ??= setInterval(() => {
        void ping();
      }, ROSTER_STREAM_HEARTBEAT_MS).unref();
    } catch (cause) {
      fail(cause);
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  }

  async function ping() {
    try {
      await authorize?.();
      send({ type: "ping" });
    } catch (cause) { fail(cause); }
  }

  async function renew(id: number, consent: boolean) {
    renewing = true;
    try {
      const grant = await credentials!(consent);
      send({ type: "media", id, credentials: grant } satisfies RosterStreamMediaFrame);
    } catch (cause) {
      const error = cause instanceof HttpError ? { status: cause.status, code: cause.code, message: cause.message } : { status: 500 };
      send({ type: "media-error", id, ...error } satisfies RosterStreamMediaFrame);
    } finally {
      renewing = false;
    }
  }

  return {
    onOpen(_event, ws) {
      socket = ws;
      unregisterRestart = registerStreamClose((code) => {
        try { close(code); } catch { /* 已关闭 */ }
      });
      unsubscribe = events.subscribe(subscriber, schedule);
      if (authExpiresAt !== undefined) {
        // OIDC 自然到期后，客户端通过 HTTPS 用刷新后的授权重新领取流票据。
        authTimer = setTimeout(() => close(1012), Math.max(0, authExpiresAt - Date.now())).unref();
      }
      void read();
    },
    onMessage({ data }) {
      if (closed || !heartbeat || typeof data !== "string" || data.length > 256) return;
      let decoded: unknown;
      try { decoded = JSON.parse(data); } catch { return; }
      const command = commandSchema.safeParse(decoded);
      if (!command.success) return;
      const now = Date.now();
      if (command.data.type === "refresh") {
        if (now - lastRefresh < 1000) return;
        lastRefresh = now;
        schedule();
      } else if (credentials && !renewing && now - lastRenewal >= 1000) {
        lastRenewal = now;
        void renew(command.data.id, command.data.consent);
      }
    },
    onClose: cleanup,
    onError: cleanup,
  };
}
