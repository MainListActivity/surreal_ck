import { displayTimeZone } from "@surreal-ck/shared/date-format";
import type { AssertWorkspaceWritable } from "../workspaces/workspace-write-access";
import { PUBLIC_ACTION, ROSTER_VERIFY_MAX_BYTES, ROSTER_VERIFY_PATH } from "@surreal-ck/shared/public-entry";
import { publicClientIp, publicProtection } from "../public-entry/protection";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { createCallerSession } from "../ai/caller-session";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { bridgeReadonlyGate } from "../meeting/bridge-gate";
import { HttpError } from "../http-error";
import {
  MAX_ROSTER_BATCH, rosterDenied, RosterMeetingService, warnRosterVerifyRejected,
  type RosterCreditorStream, type RosterInvitation, type RosterSessionCookie,
} from "../meeting/roster";
import { archiveConfigSchema } from "../meeting/roster-archive";
import { correctionPreviewSchema, correctionSubmitSchema } from "../meeting/roster-correction";
import type { MeetingEvidenceArchive } from "../meeting/evidence-archive";
import type { RosterQuery } from "../meeting/roster-gateway";
import { renderVoteReceipt } from "../meeting/roster-receipt-pdf";
import { rosterStream, RosterStreamTokens } from "../meeting/roster-stream";
import { castVoteSchema, openPollSchema } from "../meeting/roster-votes";
import type { SfuActor } from "../meeting/sfu";
import { requireOidc } from "../middleware/oidc";
import { upgradeWebSocket } from "../websocket";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { closeSurrealBounded } from "../db/surreal-close";

const adminPath = "/api/workspaces/:slug/roster-meetings";
const publicPath = "/api/meeting/roster";
const cookieName = "__Secure-meeting-roster";
const recordId = z.string().min(3).max(512);
const meetingScope = z.string().startsWith("roster_meeting:").min("roster_meeting:x".length).max(512);
const streamTokenBody = z.object({ meetingId: meetingScope.optional() });
const key = z.string().trim().min(1).max(128);
const createBody = z.object({
  title: z.string().trim().min(1).max(200),
  creation_zone: z.string().max(80).optional(),
  scheduled_at: z.iso.datetime({ offset: true }),
  ends_at: z.iso.datetime({ offset: true }).optional(),
  sheet_id: recordId,
  display_field: key.optional(),
  check_field: key.optional(),
  check_label: key.optional(),
  check_mode: z.enum(["full", "suffix4"]).optional(),
  admission: z.enum(["direct", "waiting"]).optional(),
  concurrency: z.enum(["replace", "reject"]).optional(),
  preset_key: key.optional(),
});
const verifyBody = z.strictObject({
  pass: z.string().max(160),
  code: z.string().max(32),
  check: z.string().max(512).optional(),
  turnstileToken: z.string().max(2048).optional(),
});
const batchBody = z.object({ row_ids: z.array(recordId).min(1).max(MAX_ROSTER_BATCH) });
const reissueBody = z.object({ row_id: recordId });
const generationBody = z.object({ generation: z.number().int().positive() });
const statementBody = z.object({
  kind: z.enum(["question", "statement"]),
  content: z.string().trim().min(1).max(2000),
  requestId: z.uuid().optional(),
});
const moderationBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("lock"), locked: z.boolean() }),
  z.object({ action: z.literal("focus"), focus: z.enum(["auto", "speaker", "screen"]) }),
  z.object({ action: z.literal("allow"), identity: z.uuid() }),
  z.object({ action: z.literal("withdraw"), identity: z.uuid() }),
  z.object({ action: z.literal("mute-all") }),
]);

type Options = {
  assertWorkspaceWritable?: AssertWorkspaceWritable;
  workspaceScope: Pick<WorkspaceScopeModule, "hasCurrentAdminScope">;
  openCallerSession?: typeof createCallerSession;
  protection?: typeof publicProtection;
  service?: RosterMeetingService;
  origin?: string;
  trustedProxy?: boolean;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  sourceIp?: (c: Context<AppBindings>) => string;
  evidence?: MeetingEvidenceArchive;
  streamNow?: () => number;
};

type AdminStream = { role: "admin"; database: string; meetingId: string; slug: string; actor: SfuActor };
const adminRequired = () => new HttpError(403, "meeting-roster-admin-required", "需要目标工作区的管理员身份");

function rosterPassSlot(value: string | undefined): string | undefined {
  if (value !== undefined && (value.length !== 12 || !/^[a-f0-9]{12}$/u.test(value))) throw rosterDenied();
  return value;
}

function scopedCookieName(meetingId: string, slot?: string): string {
  const meetingHash = createHash("sha256").update(meetingId).digest("hex").slice(0, 8);
  return `${cookieName}-${meetingHash}${slot ? `-${slot}` : ""}`;
}

function scopedRosterCookie(c: Context<AppBindings>, meetingId: string, slot?: string): RosterSessionCookie {
  if (!meetingScope.safeParse(meetingId).success) throw rosterDenied();
  return { raw: getCookie(c, scopedCookieName(meetingId, slot)), meetingId, slot };
}

function rosterCookie(c: Context<AppBindings>, requestedMeeting?: string): RosterSessionCookie {
  const header = c.req.header("X-Roster-Meeting");
  const slot = rosterPassSlot(c.req.header("X-Roster-Pass-Slot"));
  if (header === undefined) {
    if (requestedMeeting !== undefined) return scopedRosterCookie(c, requestedMeeting, slot);
    if (slot !== undefined) throw rosterDenied();
    return { raw: getCookie(c, cookieName) };
  }
  // Record ID 可能含有 Unicode 括号，由客户端百分号编码后放入 HTTP 头。
  if (!header || header.length > 1536) throw rosterDenied();
  let meetingId: string;
  try { meetingId = decodeURIComponent(header); }
  catch { throw rosterDenied(); }
  if (requestedMeeting !== undefined && requestedMeeting !== meetingId) throw rosterDenied();
  return scopedRosterCookie(c, meetingId, slot);
}

function setRosterCookie(c: Context<AppBindings>, name: string, value: string, maxAge: number) {
  setCookie(c, name, value, { path: publicPath, secure: true, httpOnly: true, sameSite: "Strict", maxAge });
}

function csvCell(value: string): string {
  const safe = /^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(value) || /^[\r\n\t]/u.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function configuredOrigin(value: string | undefined): string {
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new HttpError(503, "meeting-roster-unavailable", "名册会议服务尚未启用");
  }
  return url.origin;
}

function clientIp(c: Context<AppBindings>, proxy: boolean): string {
  const edge = c.req.header("cf-connecting-ip");
  if (proxy && edge && isIP(edge)) return edge;
  const bun = c.env as { requestIP?(request: Request): { address: string } | null } | undefined;
  return bun?.requestIP?.(c.req.raw)?.address ?? "unknown";
}

async function json(c: Context<AppBindings>, limit: number): Promise<unknown> {
  if (Number(c.req.header("content-length") ?? "0") > limit) return null;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(buffer + decoder.decode()) as unknown;
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function input<T>(c: Context<AppBindings>, schema: z.ZodType<T>, limit = 4096, message = "名册会议参数无效"): Promise<T> {
  const parsed = schema.safeParse(await json(c, limit));
  if (!parsed.success) throw new HttpError(400, "meeting-roster-invalid", message);
  return parsed.data;
}

function param(c: Context<AppBindings>, name: "slug" | "meeting" | "pass" | "poll"): string {
  const value = c.req.param(name);
  if (!value) throw new HttpError(400, "meeting-roster-invalid", "名册会议参数无效");
  return value;
}

const correctionInvalid = "更正内容无效：原因必填，人员、金额和人数须填写有效值，不能包含投票选择";

export function createMeetingRosterRoutes(options: Options) {
  const app = new Hono<AppBindings>();
  const protection = options.protection ?? publicProtection;
  const service = options.service ?? new RosterMeetingService();
  const tokens = new RosterStreamTokens<AdminStream | RosterCreditorStream>(options.streamNow);
  const origin = options.origin ?? env.MEETING_ROSTER_ORIGIN;
  const proxy = options.trustedProxy ?? env.MEETING_GUEST_TRUST_PROXY === "1";
  const oidc = (options.requireUser ?? requireOidc)();

  const headers: MiddlewareHandler<AppBindings> = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  };
  const dbs = new WeakMap<Request, string>();
  const admin: MiddlewareHandler<AppBindings> = async (c, next) => {
    const { db, ac } = c.var.user.raw;
    const endExisting = c.req.method === "POST" && c.req.path.endsWith("/end") && service.supportsSettlement;
    const readOnly = c.req.method === "GET" || endExisting;
    if (typeof db !== "string" || !db || ac !== "admin" || !await options.workspaceScope.hasCurrentAdminScope({
      subject: c.var.user.subject, workspaceSlug: param(c, "slug"), dbName: db, ...(readOnly ? { allowReadOnly: true as const } : {}),
    })) {
      throw adminRequired();
    }
    service.assertEnabled();
    if (c.req.method !== "GET" && !c.req.path.endsWith("/stream-token") && !c.req.path.endsWith("/grant")) {
      const ending = c.req.method === "POST" && c.req.path.endsWith("/end");
      if (!ending || !service.supportsSettlement) await options.assertWorkspaceWritable?.(db, ending ? "ongoing-meeting" : undefined);
    }
    dbs.set(c.req.raw, db);
    await next();
  };
  const database = (c: Context<AppBindings>) => dbs.get(c.req.raw)!;
  const withCaller = async <T>(c: Context<AppBindings>, run: (db: RosterQuery) => Promise<T>) => {
    const db = await (options.openCallerSession ?? createCallerSession)(c.var.user.rawToken, { logQueries: false }).catch(() => {
      throw adminRequired();
    });
    try {
      return await run(db);
    } finally {
      await closeSurrealBounded(db);
    }
  };
  const hostActor = (c: Context<AppBindings>) => {
    const { exp, name } = c.var.user.raw;
    if (typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= Date.now()) throw rosterDenied();
    return {
      workspace: database(c), subject: c.var.user.subject, expiresAt: exp * 1000, workspaceAdmin: true,
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 96) : "主持人",
    };
  };
  const requireOrigin: MiddlewareHandler<AppBindings> = async (c, next) => {
    service.assertEnabled();
    if (c.req.header("origin") !== configuredOrigin(origin)) {
      if (c.req.path === ROSTER_VERIFY_PATH) warnRosterVerifyRejected("origin_mismatch");
      throw rosterDenied();
    }
    await next();
  };
  const requireUpgrade: MiddlewareHandler<AppBindings> = async (c, next) =>
    c.req.header("upgrade")?.toLowerCase() === "websocket" ? next() : c.body(null, 426);
  const authorizeAdminStream = async ({ actor, slug, database }: AdminStream) => {
    if (actor.expiresAt <= Date.now()) throw rosterDenied();
    if (!await options.workspaceScope.hasCurrentAdminScope({ subject: actor.subject, workspaceSlug: slug, dbName: database })) {
      throw adminRequired();
    }
  };
  const csv = (c: Context<AppBindings>, site: string, entries: RosterInvitation[]) => {
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", 'attachment; filename="roster-meeting-invitations.csv"');
    const english = c.req.header("accept-language") === "en";
    const header = english ? "Name,Access code,Meeting link,ID suffix" : "姓名,访问码,参会链接,身份尾号";
    return c.body("\uFEFF" + header + "\r\n" + entries.map(({ name, code, pass, checkLabel, checkMode, identityHint }) => {
      const fragment = new URLSearchParams({ pass });
      if (checkLabel) fragment.set("check_label", checkLabel);
      if (checkMode) fragment.set("check_mode", checkMode);
      const hint = english ? identityHint.replace(/^尾号 /u, "Ending in ") : identityHint;
      return [name, code, `${site}/meeting/roster#${fragment}`, hint].map(csvCell).join(",");
    }).join("\r\n") + "\r\n");
  };

  // 桥接期统一闸：名册会议控制写（准入/拒绝/撤权/结束/录制存证操作/主持操作）
  // 在路由层、任何副作用之前一律 503 可重试；只放行信令流（stream-token）与只读。
  // 闸只挂名册会议自身路径——本路由以 / 装配进整应用，通配挂载会把闸溢出到
  // 会议以外的全部写入口（V2 心跳、工作区、AI）。/* 后缀在 Hono 同时覆盖精确路径。
  const rosterGate = bridgeReadonlyGate(() => service.mediaReadonly, (method, path) => method === "POST" && path.endsWith("/stream-token"));
  app.use(publicPath + "/*", rosterGate);
  app.use(adminPath + "/*", rosterGate);
  app.use(publicPath + "/*", headers);
  const verifySource = (c: Context<AppBindings>) =>
    options.sourceIp?.(c) ?? (protection.enabled ? publicClientIp(c) : clientIp(c, proxy));
  // 由公开入口统一限流，inspectPassStatus 另外使用核验来源的 IP 预算。
  app.get(publicPath + "/pass-status", async (c) =>
    c.json(await service.inspectPassStatus(c.req.query("pass") ?? "", verifySource(c))));

  app.post(ROSTER_VERIFY_PATH, requireOrigin, async (c) => {
    const slot = rosterPassSlot(c.req.header("X-Roster-Pass-Slot"));
    const parsed = verifyBody.safeParse(await json(c, ROSTER_VERIFY_MAX_BYTES));
    if (!parsed.success) {
      warnRosterVerifyRejected("invalid_body");
      throw rosterDenied();
    }
    const { pass, code, check, turnstileToken } = parsed.data;
    const blocked = await protection.challenge(c, PUBLIC_ACTION.roster, pass, turnstileToken, () => {
      warnRosterVerifyRejected(turnstileToken?.trim() ? "turnstile_failed" : "turnstile_missing");
      return rosterDenied();
    });
    if (blocked) {
      warnRosterVerifyRejected("challenge_rate_limited");
      return blocked;
    }
    const result = await service.verify({ pass, code, check, slot }, verifySource(c), c.req.header("user-agent")).catch((error: unknown) => {
      if (protection.enabled && error instanceof HttpError && error.status === 429) throw rosterDenied();
      throw error;
    });
    const { cookie, maxAge, ...session } = result;
    const { meetingId } = session;
    if (slot === undefined) setRosterCookie(c, cookieName, cookie, maxAge);
    setRosterCookie(c, scopedCookieName(meetingId, slot), cookie, maxAge);
    return c.json(session);
  });
  app.get(publicPath + "/session", async (c) => {
    const cookie = rosterCookie(c);
    const { maxAge, ...session } = await service.session(cookie, c.req.query("include") === "polls");
    // 将升级前签发的全局 Cookie 补写到本场作用域，过期时间沿用签名里的值。
    if (cookie.meetingId === undefined && cookie.raw && maxAge > 0) {
      const name = scopedCookieName(session.meetingId);
      if (!getCookie(c, name)) setRosterCookie(c, name, cookie.raw, maxAge);
    }
    return c.json(session);
  });
  app.post(publicPath + "/stream-token", requireOrigin, async (c) => {
    const body = c.req.raw.body ? await input(c, streamTokenBody, 4096) : {};
    const cookie = rosterCookie(c, body.meetingId);
    const scoped = cookie.meetingId === undefined ? scopedRosterCookie(c, service.cookieMeetingId(cookie)) : cookie;
    const identity = await service.streamIdentity(scoped);
    await service.assertStreamSession(identity);
    return c.json({ ...tokens.issue(identity), meetingId: identity.meetingId });
  });
  app.get(publicPath + "/stream", requireOrigin, requireUpgrade, async (c) => {
    const [meetingId, ...extraMeetings] = c.req.queries("meeting") ?? [];
    const [token, ...extraTokens] = c.req.queries("token") ?? [];
    const [requestedSlot, ...extraSlots] = c.req.queries("slot") ?? [];
    if (!meetingId || extraMeetings.length || extraTokens.length || extraSlots.length) throw rosterDenied();
    const slot = rosterPassSlot(requestedSlot);
    const cookie = scopedRosterCookie(c, meetingId, slot);
    let identity: RosterCreditorStream;
    if (token === undefined) {
      identity = await service.streamIdentity(cookie);
    } else {
      const cookieIdentity = cookie.raw === undefined ? undefined : await service.streamIdentity(cookie);
      const binding = tokens.redeem(token, (entry) =>
        entry.role === "creditor" && entry.meetingId === meetingId && entry.slot === slot
        && (!cookieIdentity || (entry.database === cookieIdentity.database && entry.passId === cookieIdentity.passId
          && entry.generation === cookieIdentity.generation && entry.session === cookieIdentity.session)));
      if (!binding || binding.role !== "creditor") throw rosterDenied();
      identity = binding;
    }
    await service.assertStreamSession(identity);
    return upgradeWebSocket(c, rosterStream({
      events: service.events, subscriber: identity,
      snapshot: () => service.streamSession(identity),
      credentials: (consent) => service.streamCredentials(identity, consent),
    }));
  });
  app.post(publicPath + "/credentials", requireOrigin, async (c) => {
    const confirmation = await json(c, 256);
    const consent = z.object({ consent: z.literal(true) }).safeParse(confirmation).success;
    return c.json(await service.credentials(rosterCookie(c), consent));
  });
  app.post(publicPath + "/raise-hand", requireOrigin, async (c) => {
    await service.raiseHand(rosterCookie(c));
    return c.body(null, 204);
  });
  app.get(publicPath + "/polls", async (c) => c.json(await service.polls(rosterCookie(c))));
  app.post(publicPath + "/polls/:poll/vote", requireOrigin, async (c) =>
    c.json(await service.vote(rosterCookie(c), param(c, "poll"), await input(c, castVoteSchema))));
  app.get(publicPath + "/polls/:poll/receipt.pdf", async (c) => {
    const language = c.req.query("lang") === "en" ? "en" : "zh";
    const pdf = await renderVoteReceipt(await service.voteReceipt(rosterCookie(c), param(c, "poll")), language, displayTimeZone(c.req.header("X-Display-Time-Zone")));
    return c.body(new Uint8Array(pdf), 200, {
      "Content-Type": "application/pdf",
      "Content-Language": language === "en" ? "en-US" : "zh-CN",
      "Content-Disposition": 'attachment; filename="meeting-vote-receipt.pdf"',
      "X-Content-Type-Options": "nosniff",
    });
  });
  app.get(publicPath + "/statements", async (c) => c.json(await service.creditorStatements(rosterCookie(c))));
  app.post(publicPath + "/statements", requireOrigin, async (c) =>
    c.json(await service.submitStatement(rosterCookie(c), await input(c, statementBody, 8192)), 201));

  const evidencePath = adminPath + "/:meeting/evidence";
  app.use(evidencePath + "/*", (c, next) => {
    if (!c.req.header("authorization")) throw new HttpError(403, "meeting-evidence-denied", "无权下载会议存证包");
    return next();
  });
  // 浏览器的 Upgrade 请求使用流票据。签发端点仍走下方的 OIDC 中间件。
  app.get(adminPath + "/:meeting/stream", headers, requireOrigin, requireUpgrade, async (c) => {
    const [token, ...extraTokens] = c.req.queries("token") ?? [];
    const meetingId = param(c, "meeting");
    const slug = param(c, "slug");
    if (extraTokens.length) throw rosterDenied();
    const binding = tokens.redeem(token, (entry) => entry.role === "admin" && entry.meetingId === meetingId && entry.slug === slug);
    if (!binding || binding.role !== "admin") throw rosterDenied();
    const authorize = () => authorizeAdminStream(binding);
    await authorize();
    return upgradeWebSocket(c, rosterStream({
      events: service.events, subscriber: binding, authorize, authExpiresAt: binding.actor.expiresAt,
      snapshot: () => service.streamLiveState(binding.actor, meetingId),
    }));
  });
  app.use(adminPath + "/:meeting/*", headers, oidc, admin);
  const evidence = () => {
    if (!options.evidence) throw new HttpError(503, "meeting-evidence-unavailable", "会议存证服务尚未启用");
    return options.evidence;
  };
  app.get(evidencePath + "/status", async (c) =>
    c.json(await evidence().status(database(c), param(c, "meeting"))));
  app.post(evidencePath + "/finalize", async (c) => {
    await service.queueEvidence(database(c), param(c, "meeting"));
    return c.body(null, 202);
  });
  app.post(evidencePath + "/delete-confirmation", async (c) =>
    c.json(await evidence().deletionConfirmation(database(c), param(c, "meeting"), c.var.user.subject)));
  app.post(evidencePath + "/delete", async (c) => {
    const { confirmation } = await input(c, z.object({ confirmation: z.string().max(128).optional() }), 512);
    await evidence().deleteSealed(database(c), param(c, "meeting"), c.var.user.subject, confirmation);
    return c.body(null, 204);
  });
  app.post(evidencePath + "/grant", async (c) => {
    const meeting = param(c, "meeting");
    const { token, ...grant } = await evidence().grant(database(c), meeting, c.var.user.subject);
    const path = evidencePath.replace(":slug", encodeURIComponent(param(c, "slug")))
      .replace(":meeting", encodeURIComponent(meeting)) + "/download";
    return c.json({ ...grant, url: `${path}?ticket=${encodeURIComponent(token)}` });
  });
  app.get(evidencePath + "/download", async (c) => {
    const blob = await evidence().download(database(c), param(c, "meeting"), c.var.user.subject, c.req.query("ticket") ?? "");
    return new Response(blob, { headers: {
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Type": "application/x-tar", "Content-Disposition": 'attachment; filename="meeting-evidence.tar"',
    } });
  });
  app.get(adminPath, headers, oidc, admin, async (c) => c.json({ meetings: await service.list(database(c)) }));
  app.post(adminPath, headers, oidc, admin, async (c) => {
    const body = await input(c, createBody);
    return c.json(await withCaller(c, (db) => service.create(db, c.var.user.subject, { ...body, creation_zone: displayTimeZone(body.creation_zone) })), 201);
  });
  app.get(adminPath + "/:meeting/live-state", async (c) =>
    c.json(await service.liveState(hostActor(c), param(c, "meeting"))));
  app.post(adminPath + "/:meeting/stream-token", async (c) => {
    const actor = hostActor(c);
    const meetingId = await service.streamMeetingId(actor.workspace, param(c, "meeting"));
    return c.json(tokens.issue({ role: "admin", database: actor.workspace, slug: param(c, "slug"), meetingId, actor }));
  });
  app.get(adminPath + "/:meeting/passes", async (c) => c.json({
    passes: await service.passes(database(c), param(c, "meeting")),
  }));
  app.post(adminPath + "/:meeting/passes", async (c) => {
    const site = configuredOrigin(origin);
    const { row_ids } = await input(c, batchBody, 512_000, `请选择 1 至 ${MAX_ROSTER_BATCH} 位有效的名册人员`);
    return csv(c, site, await service.issue(database(c), param(c, "slug"), param(c, "meeting"), row_ids, c.var.user.subject));
  });
  app.post(adminPath + "/:meeting/passes/reissue", async (c) => {
    const site = configuredOrigin(origin);
    const { row_id } = await input(c, reissueBody);
    return csv(c, site, await service.issue(database(c), param(c, "slug"), param(c, "meeting"), [row_id], c.var.user.subject, true));
  });
  app.delete(adminPath + "/:meeting/passes/:pass", async (c) => {
    await service.revoke(database(c), param(c, "meeting"), param(c, "pass"), c.var.user.subject);
    return c.body(null, 204);
  });
  app.post(adminPath + "/:meeting/start", async (c) => {
    return c.json(await service.start(hostActor(c), param(c, "meeting")), 201);
  });
  app.post(adminPath + "/:meeting/end", async (c) => {
    const outcome = await service.end(hostActor(c), param(c, "meeting"));
    return outcome === "processing" ? c.json({ status: "processing" }, 202) : c.body(null, 204);
  });
  app.get(adminPath + "/:meeting/moderation", async (c) => c.json(await service.moderation(hostActor(c), param(c, "meeting"))));
  app.post(adminPath + "/:meeting/moderation", async (c) =>
    c.json(await service.moderation(hostActor(c), param(c, "meeting"), await input(c, moderationBody))));
  app.get(adminPath + "/:meeting/polls", async (c) =>
    c.json({ polls: await service.hostPolls(database(c), param(c, "meeting")) }));
  app.post(adminPath + "/:meeting/polls", async (c) =>
    c.json(await service.openPoll(hostActor(c), param(c, "meeting"), await input(c, openPollSchema, 8192)), 201));
  app.get(adminPath + "/:meeting/voting-basis", async (c) =>
    c.json(await service.votingBasis(database(c), param(c, "meeting"))));
  app.get(adminPath + "/:meeting/corrections", async (c) =>
    c.json({ versions: await service.corrections(database(c), param(c, "meeting")) }));
  app.get(adminPath + "/:meeting/corrections/:version/evidence", async (c) => {
    const version = z.coerce.number().int().min(2).max(1_000_000).safeParse(c.req.param("version"));
    if (!version.success) throw new HttpError(400, "meeting-roster-invalid", "名册会议参数无效");
    return c.json(await service.correctionEvidence(database(c), param(c, "meeting"), version.data));
  });
  app.post(adminPath + "/:meeting/corrections/preview", async (c) =>
    c.json(await service.previewCorrection(hostActor(c), param(c, "meeting"), await input(c, correctionPreviewSchema, 512_000, correctionInvalid))));
  app.post(adminPath + "/:meeting/corrections", async (c) =>
    c.json(await service.correctResult(hostActor(c), param(c, "meeting"), await input(c, correctionSubmitSchema, 512_000, correctionInvalid)), 201));
  app.get(adminPath + "/:meeting/archive-config", async (c) =>
    c.json(await service.archiveConfig(database(c), param(c, "meeting"))));
  app.put(adminPath + "/:meeting/archive-config", async (c) => {
    const body = await input(c, archiveConfigSchema);
    return c.json(await withCaller(c, (db) => service.bindArchive(database(c), db, param(c, "meeting"), body)));
  });
  app.post(adminPath + "/:meeting/archive-config", async (c) => {
    const body = await input(c, z.object({
      weightField: archiveConfigSchema.shape.weightField,
      language: z.enum(["zh", "en"]).optional(),
    }));
    return c.json(await withCaller(c, (db) => service.provisionArchive(database(c), db, param(c, "meeting"), body.weightField, body.language)));
  });
  app.post(adminPath + "/:meeting/archive", async (c) =>
    c.json(await service.archive(hostActor(c), param(c, "meeting"))));
  app.get(adminPath + "/:meeting/statements", async (c) =>
    c.json({ statements: await service.hostStatements(database(c), param(c, "meeting")) }));
  app.get(adminPath + "/:meeting/waiting", async (c) => c.json({
    waiting: await service.waiting(database(c), param(c, "meeting")),
  }));
  for (const action of ["admit", "reject", "kick"] as const) {
    app.post(adminPath + `/:meeting/passes/:pass/${action}`, async (c) => {
      const { generation } = await input(c, generationBody);
      await service.decide(database(c), param(c, "meeting"), param(c, "pass"), generation, action, c.var.user.subject);
      return c.body(null, 204);
    });
  }
  return app;
}
