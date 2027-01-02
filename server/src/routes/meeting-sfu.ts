import { issueMeetingIce, type IceConfig } from "./meeting-ice";
import type { AssertWorkspaceWritable } from "../workspaces/workspace-write-access";
import type { TranscriptStreamErrorCode } from "@surreal-ck/shared/meeting-presentation";
import { TRANSCRIPT_ADMISSION_CLOSE, transcriptAdmissionCloseReason,
  type TranscriptAdmissionReason } from "@surreal-ck/shared/meeting-transcript-admission";
import { join } from "node:path";
import { SignalRequest, TrackSource, TrackType } from "@livekit/protocol";
import {
  MEETING_SFU_SIGNAL_PATH,
  PRIVATE_MEETING_MAX_SEATS,
  selectMeetingTopology,
} from "@surreal-ck/shared";
import { streamSSE } from "hono/streaming";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { WebhookReceiver } from "livekit-server-sdk";
import { z } from "zod";
import { env, type ServerEnv } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import type { HostedTranscriptionQuota } from "../meeting/hosted-transcription-quota";
import { UNNAMED_PARTICIPANT } from "../meeting/minutes";
import { bridgeReadonlyGate } from "../meeting/bridge-gate";
import { isSfuRoomId, PrivateMeetingSfu, type SfuActor, type SignalLease, type TranscriptStreamLease } from "../meeting/sfu";
import { SfuStateStore } from "../meeting/sfu-persistence";
import {
  googleProvider, openAiProvider, parseServiceAccount, serviceAccountToken, STREAM_SAMPLE_RATE, type TranscribeProvider,
} from "../meeting/transcribe-providers";
import { ProviderHealth, SpeakerStream, type TranscribeRouter } from "../meeting/transcribe-stream";
import { requireOidc } from "../middleware/oidc";
import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import { introspectOidcAccessToken, type OidcTokenActivityChecker } from "../oidc/introspection";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { upgradeWebSocket } from "../websocket";
import { registerStreamClose } from "../stream-restart";

const apiPath = "/api/meeting/sfu";
const rtcPath = `${MEETING_SFU_SIGNAL_PATH}/rtc`;
const webhookPath = "/internal/meeting/sfu/livekit-webhook";
const newRoom = z.object({
  mode: z.enum(["daily", "controlled"]).default("daily"),
  seats: z.number().int().positive(),
  large: z.boolean().default(false),
});
const invitation = z.strictObject({
  subject: z.string().min(1).max(256),
  role: z.enum(["listener", "speaker", "cohost"]),
});
const publicationRevision = z.strictObject({ expectedEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });

function allowsRosterSignal(data: string | ArrayBufferLike, screenOnly = false): boolean {
  try {
    const { message } = typeof data === "string" ? SignalRequest.fromJsonString(data)
      : SignalRequest.fromBinary(new Uint8Array(data));
    if (message.case === "addTrack") {
      if (screenOnly) return message.value.type === TrackType.VIDEO && message.value.source === TrackSource.SCREEN_SHARE;
      return message.value.type === TrackType.AUDIO && message.value.source === TrackSource.MICROPHONE;
    }
    if (message.case === "offer" || message.case === "answer") {
      return message.value.sdp.split(/\r?\nm=/u).slice(1).every((section) => {
        const media = screenOnly ? /^audio\s+/iu : /^video\s+/iu;
        if (!media.test(section) || /^\w+\s+0(?:[\s/]|$)/iu.test(section)) return true;
        const directions = section.split(/\r?\n/u).filter((line) => /^a=(?:sendrecv|sendonly|recvonly|inactive)$/u.test(line));
        return directions.length === 1 && (directions[0] === "a=recvonly" || directions[0] === "a=inactive");
      });
    }
    return true;
  } catch {
    return false;
  }
}
type Config = Partial<IceConfig> & Pick<ServerEnv, "MEETING_SFU_PRIVATE_URL" | "MEETING_SFU_SIGNAL_URL" | "MEETING_SFU_KEY"
  | "MEETING_SFU_SECRET" | "MEETING_SFU_APP_ORIGIN" | "MEETING_SFU_MAX_SEATS" | "NODE_ENV"
  | "MEETING_SFU_STATE_DIR" | "MEETING_EVIDENCE_DIR">;
type Options = {
  assertWorkspaceWritable?: AssertWorkspaceWritable;
  existingRosterCredential?: (actor: SfuActor, room: string) => Promise<"host" | "cohost" | undefined>;
  config?: Config;
  workspaceScope: Pick<WorkspaceScopeModule, "resolveCollaborationScope" | "hasCurrentAdminScope">;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  checkTokenActivity?: OidcTokenActivityChecker;
  service?: PrivateMeetingSfu;
  transcriptionQuota?: (workspace: string) => Pick<HostedTranscriptionQuota, "prepareFrame" | "close">;
};

function cleanOrigin(raw: string, protocols: string[]): URL | undefined {
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || url.pathname !== "/" || url.username || url.password || url.search || url.hash) return;
  return url;
}

function resolveConfig(config: Config) {
  const { MEETING_SFU_PRIVATE_URL: privateAddress, MEETING_SFU_SIGNAL_URL: signalAddress,
    MEETING_SFU_APP_ORIGIN: appAddress, MEETING_SFU_KEY: key, MEETING_SFU_SECRET: secret,
    MEETING_SFU_MAX_SEATS: maxSeats } = config;
  if (!privateAddress || !signalAddress || !key || !secret) return;
  const privateUrl = cleanOrigin(privateAddress, ["http:", "https:"]);
  const production = config.NODE_ENV === "production";
  const protocols = production ? ["https:"] : ["http:", "https:"];
  const signalUrl = cleanOrigin(signalAddress, protocols);
  const appUrl = appAddress && cleanOrigin(appAddress, protocols);
  if (!privateUrl || !signalUrl || privateUrl.hostname === signalUrl.hostname && privateUrl.port === signalUrl.port) return;
  if (production && (!appUrl || appUrl.origin === signalUrl.origin
    || !/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)[\d.]+$/u.test(privateUrl.hostname))) return;
  return { privateUrl: privateUrl.origin, signalUrl: signalUrl.origin, appOrigin: appUrl ? appUrl.origin : undefined, key, secret, maxSeats };
}

export function createPrivateMeetingSfu(config: Config = env, recordTrack?: ConstructorParameters<typeof PrivateMeetingSfu>[3],
  startDaily?: ConstructorParameters<typeof PrivateMeetingSfu>[4], readyForPromotion?: () => Promise<void>): PrivateMeetingSfu | undefined {
  const resolved = resolveConfig(config);
  const sfu = resolved && new PrivateMeetingSfu(resolved, undefined, undefined, recordTrack, startDaily, readyForPromotion,
    sfuStateStore());
  sfu?.setTranscribeRouter(meetingTranscribeRouterFromEnv());
  return sfu;
}

/**
 * 控制面持久化目录：显式 MEETING_SFU_STATE_DIR 优先，未配时沿用存证目录下的 sfu-control 子目录。
 * 两者都没有则持久化关闭（回退到重启即散会的旧行为），生产必须配其中之一。
 */
function sfuStateStore(source: Pick<ServerEnv, "MEETING_SFU_STATE_DIR" | "MEETING_EVIDENCE_DIR" | "NODE_ENV" | "MEETING_SFU_STATE_READONLY"> = env): SfuStateStore | undefined {
  const directory = source.MEETING_SFU_STATE_DIR
    ?? (source.MEETING_EVIDENCE_DIR ? join(source.MEETING_EVIDENCE_DIR, "sfu-control") : undefined);
  if (!directory && source.NODE_ENV === "production") {
    console.warn("[meeting-sfu] 未配置控制面持久化目录，发布重启将终结进行中会议");
  }
  // 桥接进程（发布切换期短暂并存）只读：收养照常以维持服务，但永不写盘——
  // 快照写者全集群唯一（长期驻留的主进程），杜绝双进程互相覆盖。
  return directory ? new SfuStateStore(directory, source.MEETING_SFU_STATE_READONLY === true) : undefined;
}

type TranscribeEnv = Pick<ServerEnv, "MEETING_TRANSCRIBE_PROVIDERS" | "MEETING_TRANSCRIBE_LANGUAGE" | "MEETING_OPENAI_API_KEY"
  | "MEETING_OPENAI_TRANSCRIBE_MODEL" | "MEETING_GOOGLE_SA_JSON" | "MEETING_GOOGLE_LOCATION" | "MEETING_GOOGLE_TRANSCRIBE_MODEL">;

/** 按 PROVIDERS 顺序组装配了凭据的提供方；一个都没有则不开放转写。 */
export function meetingTranscribeRouterFromEnv(source: TranscribeEnv = env): TranscribeRouter | undefined {
  const account = parseServiceAccount(source.MEETING_GOOGLE_SA_JSON);
  if (source.MEETING_GOOGLE_SA_JSON && !account) console.warn("[meeting-transcript] MEETING_GOOGLE_SA_JSON is not a service account key");
  const providers: TranscribeProvider[] = [];
  for (const name of new Set(source.MEETING_TRANSCRIBE_PROVIDERS.split(","))) {
    if (name === "openai" && source.MEETING_OPENAI_API_KEY) {
      providers.push(openAiProvider({
        apiKey: source.MEETING_OPENAI_API_KEY, model: source.MEETING_OPENAI_TRANSCRIBE_MODEL, language: source.MEETING_TRANSCRIBE_LANGUAGE,
      }));
    } else if (name === "google" && account) {
      providers.push(googleProvider({
        project: account.project_id, location: source.MEETING_GOOGLE_LOCATION, model: source.MEETING_GOOGLE_TRANSCRIBE_MODEL,
        language: source.MEETING_TRANSCRIBE_LANGUAGE, token: serviceAccountToken(account),
      }));
    }
  }
  return providers.length ? { providers, health: new ProviderHealth() } : undefined;
}

/** 浏览器每帧最多送 1 秒音频，单发言人 10 秒窗口内最多 1.5 倍实时量。 */
const MAX_AUDIO_FRAME = 1 + STREAM_SAMPLE_RATE * 2;
const AUDIO_WINDOW_MS = 10_000;
const AUDIO_WINDOW_BYTES = STREAM_SAMPLE_RATE * 2 * 15;
const MAX_STREAM_SPEAKERS = 64;
const streamControl = z.discriminatedUnion("t", [
  z.object({ t: z.literal("speaker"), i: z.number().int().min(0).max(MAX_STREAM_SPEAKERS - 1), id: z.string().min(1).max(256) }),
  z.object({ t: z.enum(["start", "end", "leave"]), i: z.number().int().min(0).max(MAX_STREAM_SPEAKERS - 1) }),
]);

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "meeting-sfu-invalid", "大会请求参数无效");
  return result.data;
}

function requireRoomId(value: string): string {
  if (!isSfuRoomId(value)) throw new HttpError(403, "meeting-sfu-denied", "没有权限进入或管理此大会");
  return value;
}

function validUntil(exp: unknown): number {
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= Date.now()) {
    throw new HttpError(401, "oidc-claim-invalid", "登录会话已过期");
  }
  return exp * 1000;
}

const MAX_SIGNAL_FRAME = 256 * 1024;
const MAX_WEBHOOK_BODY = 256 * 1024;
const signalParams = [
  "auto_subscribe", "reconnect", "sid", "sdk", "version", "protocol",
  "device_model", "os", "os_version", "browser", "browser_version", "adaptive_stream",
  "reconnect_reason", "network",
];

export function createMeetingSfuRoutes({
  config = env, workspaceScope, requireUser = requireOidc, checkTokenActivity = introspectOidcAccessToken,
  service, transcriptionQuota, assertWorkspaceWritable, existingRosterCredential,
}: Options) {
  const resolved = resolveConfig(config);
  const sfu = service ?? createPrivateMeetingSfu(config);
  const webhook = resolved && new WebhookReceiver(resolved.key, resolved.secret);
  const signalRequests = new WeakMap<Request, { lease: SignalLease; upstream: URL }>();
  const quotaWarningUntil = new Map<string, number>();
  let pruneQuotaWarningsAt = 0;

  function warnQuotaFailure(workspace: string, error: unknown) {
    const now = Date.now();
    if (now >= pruneQuotaWarningsAt) {
      for (const [key, until] of quotaWarningUntil) {
        if (until <= now) quotaWarningUntil.delete(key);
      }
      pruneQuotaWarningsAt = now + 60_000;
    }
    if ((quotaWarningUntil.get(workspace) ?? 0) > now) return;
    quotaWarningUntil.set(workspace, now + 60_000);
    console.warn("[meeting-transcript] 检查转录额度失败", {
      workspace, errorName: error instanceof Error ? error.name : typeof error,
    });
  }

  function requireSfu(): PrivateMeetingSfu {
    if (!sfu) throw new HttpError(503, "meeting-sfu-unavailable", "私有会议服务尚未启用");
    return sfu;
  }

  const actors = new WeakMap<Request, SfuActor>();
  const retainedRosterCredentials = new WeakSet<Request>();
  const streamLeases = new WeakMap<Request, TranscriptStreamLease>();
  const transcriptTicket: MiddlewareHandler<AppBindings> = async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!sfu?.transcribeRouter) return c.text("Not available", 503);
    const ticket = c.req.query("ticket") ?? "";
    const lease = /^[A-Za-z0-9_-]{43}$/u.test(ticket) ? sfu.claimTranscriptTicket(ticket) : undefined;
    if (!lease) return c.text("Forbidden", 403);
    streamLeases.set(c.req.raw, lease);
    await next();
  };
  const verifyActor = async (c: Context<AppBindings>) => {
    requireSfu();
    const user = c.var.user;
    const { db, ac, exp, name } = user.raw;
    const expiresAt = validUntil(exp);
    if (typeof db !== "string" || !db || (ac !== "admin" && ac !== "participant")) {
      throw new HttpError(403, "workspace-forbidden", "无法访问当前工作区");
    }
    const result = await workspaceScope.resolveCollaborationScope({ subject: user.subject, dbName: db, includeDisplayName: true });
    if (result.kind !== "participant" || result.scope.db !== db) {
      throw new HttpError(403, "workspace-forbidden", "无法访问当前工作区");
    }
    if (!(await checkTokenActivity(user.rawToken))) throw new HttpError(401, "oidc-revoked", "登录会话已失效");
    const workspaceAdmin = ac === "admin" && await workspaceScope.hasCurrentAdminScope({ subject: user.subject, dbName: db });
    const actor = {
      workspace: db, subject: user.subject, expiresAt, workspaceAdmin,
      name: result.displayName ?? (typeof name === "string" && name.trim() ? name.trim().slice(0, 96) : UNNAMED_PARTICIPANT),
    };
    if (c.req.method !== "GET" && !c.req.path.endsWith("/ticket")) {
      const ending = c.req.method === "DELETE" && /\/rooms\/[^/]+$/u.test(c.req.path);
      try { await assertWorkspaceWritable?.(db, ending ? "ongoing-meeting" : undefined); }
      catch (error) {
        if (!(error instanceof HttpError) || error.code !== "workspace-read-only" || !existingRosterCredential
          || c.req.method !== "POST" || !new RegExp(`^${apiPath}/rooms/[0-9a-f-]{36}/credentials$`, "u").test(c.req.path)
          || !await existingRosterCredential(actor, requireRoomId(c.req.param("roomId") ?? ""))) throw error;
        retainedRosterCredentials.add(c.req.raw);
      }
    }
    actors.set(c.req.raw, actor);
  };
  const authenticate: MiddlewareHandler<AppBindings> = async (c, next) => {
    await verifyActor(c);
    c.header("Cache-Control", "no-store");
    await next();
  };

  const signal: MiddlewareHandler<AppBindings> = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (!sfu || !resolved) return c.text("Not available", 503);
    const origin = c.req.header("origin");
    if (origin && resolved.appOrigin && origin !== resolved.appOrigin) return c.text("Forbidden", 403);
    if (origin && origin === resolved.appOrigin) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
    const url = new URL(c.req.url);
    if (url.search.length > 8192) return c.text("Forbidden", 403);
    const queryTokens = url.searchParams.getAll("access_token");
    const authorization = c.req.header("authorization");
    if (queryTokens.length > 1 || (authorization !== undefined && queryTokens.length !== 0)) {
      return c.text("Forbidden", 403);
    }
    const token = authorization === undefined
      ? queryTokens[0]
      : /^Bearer ([A-Za-z0-9._-]{1,8192})$/iu.exec(authorization)?.[1];
    if (!token) return c.text("Forbidden", 403);
    const lease = await sfu.authorizeSignal(token, c.req.raw.signal);
    if (!lease) return c.text("Forbidden", 403);
    if (lease === "unavailable") return c.text("Not available", 503);
    const target = new URL(c.req.path.endsWith("/validate") ? "/rtc/validate" : "/rtc", resolved.privateUrl);
    target.searchParams.set("access_token", token);
    for (const name of signalParams) {
      const value = url.searchParams.get(name);
      if (value !== null) target.searchParams.set(name, value);
    }
    signalRequests.set(c.req.raw, { lease, upstream: target });
    await next();
  };

  // 桥接期统一闸：控制类写（建房/邀请/踢人/结束/录制启停/转写开关/停发）在路由层、
  // 任何副作用之前一律 503 可重试；只放行信令、续租取票（credentials、转写票据）与只读。
  const allowWhileReadonly = (method: string, path: string) => method === "POST"
    && new RegExp(`^${apiPath}/rooms/[0-9a-f-]{36}/(?:credentials|transcription/ticket)$`, "u").test(path);
  return new Hono<AppBindings>()
    .use(`${apiPath}/*`, bridgeReadonlyGate(() => sfu?.isReadonly === true, allowWhileReadonly))
    .post(
      webhookPath,
      (c, next) => c.req.header("x-edge-proxy-secret") === undefined ? next() : c.body(null, 404),
      bodyLimit({ maxSize: MAX_WEBHOOK_BODY, onError: (c) => c.text("Payload Too Large", 413) }),
      async (c) => {
        if (!sfu || !webhook) return c.body(null, 503);
        const auth = c.req.header("authorization");
        if (!auth) return c.body(null, 403);
        const raw = await c.req.text();
        const event = await webhook.receive(raw, auth).catch(() => undefined);
        if (!event) return c.body(null, 403);
        // 桥接副本对所有事件一律 503（可重投）：名册出席与录制存证都是控制性结果，
        // 只读副本的内存态不完整，落库即污染权威时间线。LiveKit 对非 2xx 重投，
        // 事件由存活进程（或切换完成后的新主）在状态完整时处理，不丢不错。
        if (sfu.isReadonly) return c.body(null, 503);
        sfu.observeRosterRoom(event);
        const roomId = sfu.observeLiveKitPresence(event);
        if (roomId && !await sfu.flushRosterEvents(roomId)) return c.body(null, 503);
        await sfu.observeRecording(event);
        return c.body(null, 204);
      },
    )
    .get(`${apiPath}/availability`, requireUser(), (c) => c.json({
      enabled: Boolean(sfu), maxSeats: resolved?.maxSeats ?? 0, transcription: Boolean(sfu?.transcriptionAvailable),
    }))
    .post(`${apiPath}/rooms`, requireUser(), authenticate, async (c) => {
      const options = validate(newRoom, await c.req.json().catch(() => null));
      if (options.seats > PRIVATE_MEETING_MAX_SEATS) {
        throw new HttpError(409, "meeting-sfu-capacity", "私有会议容量已满，请减少预计人数或稍后重试");
      }
      // M-08 的名册准入和 M-13 的必录存证可用前，不启动正式外部会议。
      if (options.mode === "controlled") {
        throw new HttpError(503, "meeting-sfu-controlled-unavailable", "名册核验与全程存证未启用，暂不能创建正式外部会议");
      }
      if (selectMeetingTopology(options.mode, options.seats, options.large) === "mesh") {
        throw new HttpError(400, "meeting-sfu-topology", "此场次可使用普通会议，或显式选择私有大会");
      }
      return c.json(await requireSfu().create(actors.get(c.req.raw)!, options.seats), 201);
    })
    .get(`${apiPath}/rooms/:roomId/participants`, requireUser(), authenticate, async (c) =>
      c.json(await requireSfu().participants(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")))))
    .post(`${apiPath}/rooms/:roomId/participants`, requireUser(), authenticate, async (c) => {
      const actor = actors.get(c.req.raw)!;
      const roomId = requireRoomId(c.req.param("roomId"));
      await requireSfu().participants(actor, roomId);
      const input = validate(invitation, await c.req.json().catch(() => null));
      const result = await workspaceScope.resolveCollaborationScope({ subject: input.subject, dbName: actor.workspace, includeDisplayName: true });
      if (result.kind !== "participant" || result.scope.db !== actor.workspace) {
        throw new HttpError(403, "meeting-sfu-denied", "只能邀请当前工作区的有效成员");
      }
      return c.json(await requireSfu().invite(actor, roomId, input.subject, input.role, result.displayName), 201);
    })
    .get(`${apiPath}/rooms/:roomId/recording`, requireUser(), authenticate, async (c) =>
      c.json(await requireSfu().recordingState(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")))))
    .post(`${apiPath}/rooms/:roomId/recording`, requireUser(), authenticate, async (c) =>
      c.json(await requireSfu().startDailyRecording(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")))))
    .delete(`${apiPath}/rooms/:roomId/recording`, requireUser(), authenticate, async (c) =>
      c.json(await requireSfu().stopDailyRecording(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")))))
    .get(`${apiPath}/rooms/:roomId/transcript`, requireUser(), authenticate, (c) => {
      const after = Number(c.req.query("after") ?? 0);
      const roomId = requireRoomId(c.req.param("roomId"));
      let cursor = Number.isSafeInteger(after) && after > 0 ? after : 0;
      const read = () => requireSfu().transcript(actors.get(c.req.raw)!, roomId, cursor);
      const first = read(); // 发送响应头前先校验房间权限，旧客户端及会后补读仍返回 JSON。
      if (c.req.header("accept") !== "text/event-stream") return c.json(first);
      const response = streamSSE(c, async (stream) => {
        const unregister = registerStreamClose(() => stream.abort());
        const start = Date.now();
        let checked = start;
        let sent = 0;
        let previous = "";
        let state = first;
        try {
          while (!stream.aborted && !stream.closed && !c.req.raw.signal.aborted) {
            const data = JSON.stringify(state);
            if (data !== previous || Date.now() - sent >= 5_000) {
              await stream.writeSSE({ data });
              sent = Date.now();
              previous = data;
              cursor = Math.max(cursor, state.latest);
            }
            await stream.sleep(750);
            if (stream.aborted || Date.now() - start >= 90_000) break;
            // 每次读都检查参会资格及票据过期，定期复核工作区、管理权限和 IdP 撤销。
            if (Date.now() - checked >= 10_000) {
              await verifyActor(c);
              checked = Date.now();
            }
            state = read();
          }
        } catch {
          // 复核失败即关闭，不向客户端暴露内部错误。下次连接重新鉴权。
        } finally {
          unregister();
        }
      });
      response.headers.set("Cache-Control", "private, no-store, no-transform");
      response.headers.set("X-Accel-Buffering", "no");
      return response;
    })
    .post(`${apiPath}/rooms/:roomId/transcription`, requireUser(), authenticate, (c) =>
      c.json(requireSfu().setTranscribing(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")), true)))
    .delete(`${apiPath}/rooms/:roomId/transcription`, requireUser(), authenticate, (c) =>
      c.json(requireSfu().setTranscribing(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")), false)))
    .post(`${apiPath}/rooms/:roomId/transcription/ticket`, requireUser(), authenticate, (c) =>
      c.json(requireSfu().issueTranscriptTicket(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")))))
    // 主持人端落库管线断开且自动重建无效时的告警上报：只写 ops_alert（按 room 去重），不携带任何会议内容。
    .post(`${apiPath}/rooms/:roomId/transcription/persistence-alert`, requireUser(), authenticate, async (c) => {
      const roomId = requireRoomId(c.req.param("roomId"));
      const actor = actors.get(c.req.raw)!;
      await sendCompanyOpsAlert({
        key: `meeting-transcript-persistence:${roomId}`,
        severity: "critical",
        title: "会议纪要落库中断：主持人端持久化管线断开且自动重建无效",
        detail: { room: roomId, subject: actor.subject, workspace: actor.workspace },
      }).catch(() => undefined);
      return c.body(null, 204);
    })
    .get(`${apiPath}/transcription/stream`, transcriptTicket, upgradeWebSocket((c) => {
      const lease = streamLeases.get(c.req.raw)!;
      const service = requireSfu();
      const speakers = new Map<number, { id: string; stream: SpeakerStream; since: number; bytes: number }>();
      const quota = transcriptionQuota?.(lease.actor.workspace);
      let pending = Promise.resolve();
      let queued = 0;
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const drop = (index: number) => {
        speakers.get(index)?.stream.close();
        speakers.delete(index);
      };
      let unregisterRestart: (() => void) | undefined;
      const shutdown = () => {
        if (closed) return;
        closed = true;
        unregisterRestart?.();
        unregisterRestart = undefined;
        if (timer) clearInterval(timer);
        timer = undefined;
        for (const index of [...speakers.keys()]) drop(index);
        void quota?.close().catch(() => console.warn("[meeting-transcript] 归还转录额度失败"));
      };
      return {
        onOpen(_event, socket) {
          unregisterRestart = registerStreamClose((code, reason) => {
            try { socket.close(code, reason); } catch { /* 已关闭 */ }
          });
          timer = setInterval(() => {
            if (!service.transcriptStreamOpen(lease)) socket.close(1000, "meeting-transcript-closed");
          }, 5_000);
        },
        onMessage({ data }, socket) {
          const processMessage = async () => {
            if (closed) return;
            const router = service.transcribeRouter;
            if (!router || !service.transcriptStreamOpen(lease)) return socket.close(1000, "meeting-transcript-closed");
            if (typeof data === "string") {
              let message: z.infer<typeof streamControl>;
              try {
                message = streamControl.parse(JSON.parse(data));
              } catch {
                return socket.close(1008, "meeting-transcript-message");
              }
              if (message.t === "speaker") {
                if (speakers.get(message.i)?.id === message.id) return;
                drop(message.i);
                if (!service.transcriptSpeaker(lease, message.id)) {
                  socket.send(JSON.stringify({ t: "error", i: message.i, code: "speakerMissing" satisfies TranscriptStreamErrorCode }));
                  return;
                }
                const id = message.id;
                const stream = new SpeakerStream(router, {
                  partial: (text) => service.transcriptPartial(lease, id, text),
                  final: (text) => service.transcriptFinal(lease, id, text),
                  unavailable: (code) => {
                    if (socket.readyState === WebSocket.OPEN) {
                      socket.send(JSON.stringify({ t: "error", i: message.i, code }));
                    }
                  },
                  provider: (name) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "provider", i: message.i, p: name })); },
                });
                speakers.set(message.i, { id, stream, since: Date.now(), bytes: 0 });
              } else if (message.t === "leave") {
                drop(message.i);
              } else {
                const speaker = speakers.get(message.i);
                if (message.t === "start") speaker?.stream.start();
                else speaker?.stream.end();
              }
              return;
            }
            if (data instanceof Blob) return socket.close(1008, "meeting-transcript-type");
            const bytes = new Uint8Array(data as ArrayBufferLike);
            if (bytes.byteLength < 3 || bytes.byteLength > MAX_AUDIO_FRAME || (bytes.byteLength - 1) % 2 !== 0) {
              return socket.close(1008, "meeting-transcript-frame");
            }
            const speaker = speakers.get(bytes[0]!);
            if (!speaker) return;
            const now = Date.now();
            if (now - speaker.since >= AUDIO_WINDOW_MS) {
              speaker.since = now;
              speaker.bytes = 0;
            }
            speaker.bytes += bytes.byteLength - 1;
            if (speaker.bytes > AUDIO_WINDOW_BYTES) return socket.close(1008, "meeting-transcript-rate");
            // 复制到对齐的新缓冲区再按 16 位解读。
            const pcm = new Int16Array(bytes.slice(1).buffer);
            if (!quota) {
              speaker.stream.audio(pcm);
              return;
            }
            let reason: TranscriptAdmissionReason = "service-error";
            for (let attempt = 0; attempt < 2; attempt++) {
              const admission = await quota.prepareFrame(pcm.length).catch((error: unknown) => {
                warnQuotaFailure(lease.actor.workspace, error);
                return { ok: false, reason: "service-error" } as const;
              });
              if (closed) return;
              if (!service.transcriptStreamOpen(lease)) {
                return socket.close(1000, "meeting-transcript-closed");
              }
              if (!admission.ok) {
                reason = admission.reason;
                break;
              }
              if (admission.consume()) {
                speaker.stream.audio(pcm);
                return;
              }
              // Recheck a stale permit; this frame has not reached the provider.
            }
            shutdown();
            socket.close(TRANSCRIPT_ADMISSION_CLOSE, transcriptAdmissionCloseReason(reason));
          };
          if (queued >= 2 * MAX_STREAM_SPEAKERS) return socket.close(1008, "meeting-transcript-backpressure");
          queued += 1;
          pending = pending.then(processMessage).catch(() => {
            if (!closed) socket.close(1011, "meeting-transcript-unavailable");
          }).finally(() => { queued -= 1; });
        },
        onClose: shutdown,
        onError: shutdown,
      };
    }), (c) => c.text("WebSocket required", 426))
    .post(`${apiPath}/rooms/:roomId/credentials`, requireUser(), bodyLimit({ maxSize: 256 }), authenticate, async (c) => {
      const actor = actors.get(c.req.raw)!;
      const consent = z.object({ consent: z.literal(true) }).safeParse(await c.req.json().catch(() => null)).success;
      const room = requireRoomId(c.req.param("roomId"));
      const grant = await requireSfu().credentials(actor, room, consent,
        retainedRosterCredentials.has(c.req.raw) ? () => existingRosterCredential!(actor, room) : undefined);
      const ice = issueMeetingIce(config, actor.subject, actor.workspace, actor.expiresAt / 1000);
      return c.json(ice ? { ...grant, ice } : grant);
    })
    .post(`${apiPath}/rooms/:roomId/participants/:identity/stop-publishing`, requireUser(), bodyLimit({ maxSize: 128 }), authenticate, async (c) => {
      const raw = await c.req.text();
      let input: unknown;
      if (raw) {
        try { input = JSON.parse(raw); } catch { input = null; }
      }
      const expectedEpoch = raw ? validate(publicationRevision, input).expectedEpoch : undefined;
      await requireSfu().stopPublishing(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")), c.req.param("identity"), expectedEpoch);
      return c.body(null, 204);
    })
    .post(`${apiPath}/rooms/:roomId/participants/:identity/allow-publishing`, requireUser(), bodyLimit({ maxSize: 128 }), authenticate, async (c) => {
      const input = validate(publicationRevision, await c.req.json().catch(() => null));
      await requireSfu().allowPublishing(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")), c.req.param("identity"), input.expectedEpoch);
      return c.body(null, 204);
    })
    .delete(`${apiPath}/rooms/:roomId/participants/:identity`, requireUser(), authenticate, async (c) => {
      await requireSfu().kick(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")), c.req.param("identity"));
      return c.body(null, 204);
    })
    .delete(`${apiPath}/rooms/:roomId`, requireUser(), authenticate, async (c) => {
      await requireSfu().end(actors.get(c.req.raw)!, requireRoomId(c.req.param("roomId")));
      return c.body(null, 204);
    })
    .get(`${rtcPath}/validate`, signal, async (c) => {
      try {
        const response = await fetch(signalRequests.get(c.req.raw)!.upstream, {
          signal: AbortSignal.timeout(3000), redirect: "error",
        });
        // 授权已在 authorizeSignal 判过：上游非 2xx 里 5xx 是可恢复故障——必须可重试，
        // 误答 403 会被客户端重连逻辑当终态；仅上游明确 4xx 才按终态拒绝。
        if (response.ok) return c.text("success", 200);
        return c.text("Not available", response.status >= 500 ? 503 : 403);
      } catch {
        return c.text("Not available", 503);
      }
    })
    .get(rtcPath, signal, upgradeWebSocket((c) => {
      const { lease, upstream } = signalRequests.get(c.req.raw)!;
      upstream.protocol = upstream.protocol === "https:" ? "wss:" : "ws:";
      let socket: WebSocket | undefined;
      let paused = false;
      let detach: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterSignalRestart: (() => void) | undefined;
      return {
        onOpen(_event, downstream) {
          function close() {
            if (timer) clearTimeout(timer);
            detach?.();
            if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
            if (downstream.readyState < WebSocket.CLOSING) downstream.close(1008, "meeting-sfu-closed");
          }
          unregisterSignalRestart = registerStreamClose((code) => {
            try {
              if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
              if (downstream.readyState < WebSocket.CLOSING) downstream.close(code, "service-restart");
            } catch { /* 已关闭 */ }
          });
          detach = sfu?.attachSignal(lease, close, () => { paused = true; });
          if (!detach) return close();
          try {
            socket = new WebSocket(upstream);
            socket.binaryType = "arraybuffer";
            timer = setTimeout(close, 3000);
            socket.onopen = () => { if (timer) clearTimeout(timer); };
            socket.onmessage = ({ data }) => {
              if (paused) return;
              if (typeof data !== "string" && !(data instanceof ArrayBuffer)) return close();
              if ((typeof data === "string" ? data.length : data.byteLength) > MAX_SIGNAL_FRAME) return close();
              downstream.send(data);
            };
            socket.onerror = close;
            socket.onclose = ({ code }) => {
              detach?.();
              if (timer) clearTimeout(timer);
              if (downstream.readyState < WebSocket.CLOSING) downstream.close(code === 1000 ? 1000 : 1011, "meeting-sfu-disconnected");
            };
          } catch {
            close();
          }
        },
        onMessage({ data }, downstream) {
          if (paused) return;
          if (data instanceof Blob) return downstream.close(1008, "meeting-sfu-signal-type");
          const size = typeof data === "string" ? data.length : data.byteLength;
          if (size > MAX_SIGNAL_FRAME || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_SIGNAL_FRAME) {
            downstream.close(1008, "meeting-sfu-signal-limit");
          } else if (!(lease.microphoneOnly || lease.screenOnly) || allowsRosterSignal(data, lease.screenOnly)) {
            socket.send(data);
          }
        },
        onClose() {
          unregisterSignalRestart?.();
          unregisterSignalRestart = undefined;
          if (timer) clearTimeout(timer);
          detach?.();
          if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
        },
      };
    }), (c) => c.text("WebSocket required", 426));
}
