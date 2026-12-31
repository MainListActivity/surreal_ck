import { displayTimeZone } from "@surreal-ck/shared/date-format";
import { env } from "../env";
import { BusinessArchiveChanged, businessArchiveChangedTrailer, exportBusiness } from "../workspaces/business-export";
import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
import {
  MaxFileSizeExceededError,
  MaxHeaderSizeExceededError,
  MaxPartsExceededError,
  MaxTotalSizeExceededError,
  parseMultipartRequest,
  type MultipartPart,
} from "@remix-run/multipart-parser";
import { bodyLimit } from "hono/body-limit";
import { publicProtection } from "../public-entry/protection";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { claimCsvCell, claimReceiptNo } from "@surreal-ck/shared/claims-portal";
import type { CreditorAnnouncementSummary } from "@surreal-ck/shared/creditor-announcements";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import { managePaperTasks, noPaperTask, paperTasks, requirePaperTask } from "../claims-portal/paper-assignments";
import { paperIntake } from "../claims-portal/paper";
import { ClaimsPortalService, type ClaimsQueryable } from "../claims-portal/service";
import { ensureClaimsWorkbook } from "../claims-portal/workbook";
import { createCallerSession } from "../ai/caller-session";
import { createWorkspaceScopeModule } from "../workspaces/workspace-scope";
import type { SubmissionDraftInput } from "../claims-portal/validation";
import { renderClaimRecordPdf } from "../claims-portal/record-pdf";
import { FILING_PAUSED, MAX_ATTACHMENT_BYTES, OPEN_FAILURE_MESSAGE } from "../claims-portal/constants";
import { closeSurrealBounded } from "../db/surreal-close";

export type ClaimsPortalRouteOptions = {
  protection?: typeof publicProtection;
  service?: ClaimsPortalService;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  getAnnouncementSummary?: (workspaceDb: string, slug: string) => Promise<CreditorAnnouncementSummary | null>;
  workspaceScope?: Pick<ReturnType<typeof createWorkspaceScopeModule>, "hasCurrentAdminScope"> & Partial<Pick<ReturnType<typeof createWorkspaceScopeModule>, "resolveCollaborationScope">>;
  openCallerSession?: typeof createCallerSession;
  systemWorkbookSession?: Parameters<typeof ensureClaimsWorkbook>[2];
  assertWorkspaceWritable?: (database: string) => Promise<void>;
};

/** 两种上传格式都需要为文件名、类型和编码信封留出空间。 */
const ATTACHMENT_REQUEST_OVERHEAD_BYTES = 64 * 1024;
const MAX_MULTIPART_ATTACHMENT_REQUEST_BYTES = MAX_ATTACHMENT_BYTES + ATTACHMENT_REQUEST_OVERHEAD_BYTES;
const MAX_JSON_ATTACHMENT_REQUEST_BYTES = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) + ATTACHMENT_REQUEST_OVERHEAD_BYTES;

function attachmentDisposition(name: string, fallback = name): string {
  const fileName = name.replace(/[/\\\r\n]/gu, "_");
  const safeName = fallback.replace(/[^ -~]|["/\\]/gu, "_");
  const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`;
}

async function readMultipartAttachment(request: Request) {
  const parts = new Map<string, MultipartPart>();
  try {
    // 读取请求中的原始 MIME，避免 Bun 根据文件名重推 File.type。
    for await (const part of parseMultipartRequest(request, {
      maxFileSize: MAX_ATTACHMENT_BYTES,
      maxTotalSize: MAX_MULTIPART_ATTACHMENT_REQUEST_BYTES,
      maxParts: 16,
    })) {
      if (part.name) parts.set(part.name, part);
    }
  } catch (error) {
    if (error instanceof MaxFileSizeExceededError || error instanceof MaxTotalSizeExceededError
        || error instanceof MaxPartsExceededError || error instanceof MaxHeaderSizeExceededError) {
      throw new HttpError(413, "attachment-too-large", "附件请求超出大小限制，请选择单个 20MB 以内的文件");
    }
    throw new HttpError(400, "attachment-bytes-required", "附件读取失败，请重新选择文件");
  }
  return parts;
}

function assertAdminScope(user: AppBindings["Variables"]["user"], dbName: string): void {
  const raw = user.raw as { db?: unknown; ac?: unknown };
  if (raw.db !== dbName || raw.ac !== "admin") {
    throw new HttpError(403, "claims-portal-scope-mismatch", "需要目标工作区的 admin 身份");
  }
}

function portalLinkOrigin(header: string | undefined, requestUrl: string): string {
  if (header && URL.canParse(header)) {
    const caller = new URL(header);
    if (caller.protocol === "http:" || caller.protocol === "https:") return caller.origin;
  }
  return new URL(requestUrl).origin;
}

function readJsonBody(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readSubmissionDraft(c: Context<AppBindings>): Promise<SubmissionDraftInput & { lateSupplementAcknowledged?: unknown }> {
  const value: unknown = await c.req.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "claims-draft-invalid", "申报内容格式有误，请重新填写后提交");
  }
  return value;
}

export function createClaimsPortalRoutes(
  options: ClaimsPortalRouteOptions = {},
): Hono<AppBindings> {
  const routes = new Hono<AppBindings>();
  const protection = options.protection ?? publicProtection;
  const service = options.service ?? new ClaimsPortalService();
  const requireUser = options.requireUser ?? requireOidc;
  const scope = options.workspaceScope ?? createWorkspaceScopeModule();

  const exporting = new Set<string>();
  const throttle = new Map<string, number>();
  routes.get("/api/workspaces/:slug/business-export", requireUser(), async (c) => {
    const supportsChangeTrailer = c.req.header("x-workspace-export-format") === "2";
    const slug = c.req.param("slug");
    const db = await service.resolveWorkspaceDb(slug);
    const user = c.var.user;
    assertAdminScope(user, db);
    if (user.raw.ns !== env.SURREAL_NS) throw new HttpError(403, "workspace-export-forbidden", "工作区不匹配");
    const check = async () => {
      if (c.req.raw.signal.aborted || !await scope.hasCurrentAdminScope({
        subject: user.subject, workspaceSlug: slug, dbName: db, allowReadOnly: true,
      })) throw new HttpError(403, "workspace-export-forbidden", "需要当前工作区的管理员权限");
    };
    await check();
    const now = Date.now();
    for (const [name, until] of throttle) if (until <= now) throttle.delete(name);
    if (throttle.has(db) || exporting.has(db) || exporting.size >= 2) throw new HttpError(429, "workspace-export-busy", "稍后再试");
    throttle.set(db, now + 60_000);
    exporting.add(db);
    try {
      const caller = await (options.openCallerSession ?? createCallerSession)(user.rawToken, { logQueries: false });
      const iterator = exportBusiness({
        db, check,
        query: (sql, vars) => caller.query(sql, vars).collect(),
        download: async (attachmentId, expectedKey) => {
          await check();
          return (await service.managerDownload({ workspaceDb: db, attachmentId, expectedKey })).body;
        },
      });
      let done = false;
      const close = async () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        c.req.raw.signal.removeEventListener("abort", abort);
        exporting.delete(db);
        await closeSurrealBounded(caller);
      };
      const abort = () => { void close(); };
      const timer = setTimeout(abort, 15 * 60_000);
      c.req.raw.signal.addEventListener("abort", abort, { once: true });
      const stream = new ReadableStream<NodeJS.BufferSource>({
        async pull(controller) {
          try {
            if (done) throw new Error();
            const chunk = await iterator.next();
            if (done) throw new Error();
            if (!chunk.done) {
              const bytes = chunk.value;
              controller.enqueue(bytes.buffer instanceof ArrayBuffer
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Uint8Array.from(bytes));
            } else { controller.close(); await close(); }
          } catch (cause) {
            if (supportsChangeTrailer && !done && cause instanceof BusinessArchiveChanged) {
              controller.enqueue(Uint8Array.from(businessArchiveChangedTrailer()));
              controller.close();
            } else controller.error(new Error("workspace-export-incomplete"));
            await close();
          }
        },
        cancel: close,
      });
      // Only compress for clients that explicitly accept gzip. Keep the saved TAR unchanged.
      const gzip = supportsChangeTrailer && c.req.header("accept-encoding")?.split(",").some(entry => {
        const match = /^gzip(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/iu.exec(entry.trim());
        return match && Number(match[1] ?? 1) > 0;
      });
      const headers = new Headers({
        "content-type": "application/x-tar", "cache-control": "private, no-store, no-transform",
        "x-content-type-options": "nosniff", "content-disposition": 'attachment; filename="workspace.tar"',
        vary: "Accept-Encoding, X-Workspace-Export-Format",
      });
      if (gzip) headers.set("content-encoding", "gzip");
      return new Response(gzip ? stream.pipeThrough(new CompressionStream("gzip")) : stream, { headers });
    } catch (err) {
      exporting.delete(db);
      throw err;
    }
  });

  async function announcementContext(workspaceDb: string, slug: string) {
    // 公告读取失败时，申报会话与写入响应仍按原结果返回。
    const announcement = await options.getAnnouncementSummary?.(workspaceDb, slug).catch(() => null);
    return { announcement: announcement ?? null };
  }

  // ── 公开：债权人令牌入口 ──────────────────────────────────────────────

  routes.use("/api/claims-portal/:slug/:token/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  // 公开入口的 traffic 中间件按 claims 限流，查询状态无需人机验证。
  routes.get("/api/claims-portal/:slug/:token/status", async (c) => {
    c.header("Cache-Control", "no-store");
    const status = await service.getTokenBootstrapStatus({ slug: c.req.param("slug"), tokenPlaintext: c.req.param("token") });
    const siteKey = protection.privateClaimsTurnstileSiteKey;
    return c.json(status.tokenStatus === "active" && siteKey ? { ...status, privateTurnstileSiteKey: siteKey } : status);
  });

  const denied = () => new HttpError(401, "claims-open-failed", OPEN_FAILURE_MESSAGE);
  routes.post("/api/claims-portal/:slug/:token/session", bodyLimit({
    maxSize: 8192,
    onError: () => { throw new HttpError(413, "claims-open-invalid", "姓名或识别码过长，请核对后重试"); },
  }), async (c) => {
    const slug = c.req.param("slug");
    const token = c.req.param("token");
    const body = readJsonBody(await c.req.json().catch(() => null));
    const blocked = await protection.challenge(c, PUBLIC_ACTION.claims, JSON.stringify([slug, token]), body.turnstileToken, denied);
    if (blocked) return blocked;
    const name = typeof body.name === "string" ? body.name : "";
    const identityCode =
      typeof body.identityCode === "string"
        ? body.identityCode
        : typeof body.identity_code === "string"
          ? body.identity_code
          : "";
    if (!name.trim() || !identityCode.trim()) {
      throw new HttpError(400, "claims-open-invalid", "请填写姓名或名称及唯一识别码");
    }

    const opened = await (async () => {
      try {
        const workspaceDb = await service.resolveWorkspaceDb(slug);
        const session = await service.openSession({ workspaceDb, slug, tokenPlaintext: token, name, identityCode });
        return { ...session, workspaceDb };
      } catch (error) {
        if (protection.enabled && error instanceof HttpError &&
          ["workspace-not-found", "claims-token-locked"].includes(error.code)) throw denied();
        throw error;
      }
    })();

    return c.json({ ok: true, sessionToken: opened.sessionToken, rosterId: opened.rosterId, exp: opened.exp,
      ...await announcementContext(opened.workspaceDb, slug) });
  });

  async function authenticatedCreditor(c: Context<AppBindings, "/api/claims-portal/:slug/:token">) {
    const slug = c.req.param("slug");
    const token = c.req.param("token");
    const { dbName: workspaceDb, name } = await service.resolvePortalWorkspace(slug);
    const sessionToken = /^Bearer (\S+)$/iu.exec(c.req.header("Authorization") ?? "")?.[1];
    const session = service.verifyPortalSession({ sessionToken, slug });
    await service.assertTokenMatchesSession({
      workspaceDb,
      tokenPlaintext: token,
      tokenId: session.tokenId,
      rosterId: session.rosterId,
    });
    return { workspaceDb, ...session, workspaceName: name?.trim() || slug, slug };
  }

  async function readPortalRecord(c: Context<AppBindings, "/api/claims-portal/:slug/:token">) {
    const creditor = await authenticatedCreditor(c);
    return { ...creditor, record: await service.getSubmission(creditor) };
  }

  async function writableCreditor(c: Context<AppBindings, "/api/claims-portal/:slug/:token">) {
    const creditor = await authenticatedCreditor(c);
    try {
      await options.assertWorkspaceWritable?.(creditor.workspaceDb);
    } catch (error) {
      if (error instanceof HttpError && error.code === "workspace-read-only") {
        throw new HttpError(409, error.code, FILING_PAUSED);
      }
      throw error;
    }
    return creditor;
  }

  const verifyWrite: MiddlewareHandler<AppBindings, "/api/claims-portal/:slug/:token/*"> = async (c, next) => {
    const key = JSON.stringify([c.req.param("slug"), c.req.param("token")]);
    const blocked = await protection.challenge(c, PUBLIC_ACTION.claimsWrite, key, c.req.header("x-turnstile-token"), denied);
    return blocked ?? next();
  };

  const limitPortalWrite = bodyLimit({
    maxSize: 32 * 1024,
    onError: () => { throw new HttpError(413, "claims-portal-body-too-large", "提交内容过长，请缩短后重试"); },
  });

  routes.get("/api/claims-portal/:slug/:token/claims-schedule", async (c) => {
    const schedule = await service.getClaimsSchedule(await authenticatedCreditor(c));
    return c.json({ ok: true, ...schedule });
  });

  routes.post("/api/claims-portal/:slug/:token/objections", limitPortalWrite, verifyWrite, async (c) => {
    const creditor = await writableCreditor(c);
    const objection = await service.fileObjection(creditor, readJsonBody(await c.req.json().catch(() => null)));
    return c.json({ ok: true, objection }, 201);
  });

  routes.get("/api/claims-portal/:slug/:token/payout-account", async (c) => {
    const payoutAccount = await service.getPayoutAccount(await authenticatedCreditor(c));
    return c.json({ ok: true, payoutAccount });
  });

  routes.put("/api/claims-portal/:slug/:token/payout-account", limitPortalWrite, verifyWrite, async (c) => {
    const creditor = await writableCreditor(c);
    const payoutAccount = await service.savePayoutAccount(creditor, readJsonBody(await c.req.json().catch(() => null)));
    return c.json({ ok: true, payoutAccount });
  });

  routes.get("/api/claims-portal/:slug/:token/submission", async (c) => {
    const { record, workspaceName, workspaceDb, slug, exp } = await readPortalRecord(c);
    return c.json({ ok: true, ...record, workspaceName, exp, ...await announcementContext(workspaceDb, slug) });
  });

  routes.get("/api/claims-portal/:slug/:token/submission.pdf", async (c) => {
    const { record, workspaceName } = await readPortalRecord(c);
    if (!record.submission || record.submission.status === "draft") {
      throw new HttpError(409, "claims-not-submitted", "提交申报后才能下载往来记录");
    }
    const receiptNo = claimReceiptNo(record.submission.id);
    const suffix = receiptNo ? `-${receiptNo}.pdf` : ".pdf";
    const pdf = await renderClaimRecordPdf(record, record.submission, record.caseName || workspaceName, displayTimeZone(c.req.header("X-Display-Time-Zone")));
    return c.body(new Uint8Array(pdf), 200, {
      "Cache-Control": "private, no-store",
      "Content-Type": "application/pdf",
      "Content-Disposition": attachmentDisposition(`申报回执${suffix}`, `claim-receipt${suffix}`),
      "Referrer-Policy": "no-referrer",
    });
  });

  routes.put("/api/claims-portal/:slug/:token/submission", async (c) => {
    const { workspaceDb, rosterId, tokenId, slug } = await writableCreditor(c);
    const submission = await service.saveDraft({
      workspaceDb,
      rosterId,
      tokenId,
      draft: await readSubmissionDraft(c),
    });
    return c.json({ ok: true, submission, ...await announcementContext(workspaceDb, slug) });
  });

  routes.post("/api/claims-portal/:slug/:token/submission/submit", verifyWrite, async (c) => {
    const { workspaceDb, rosterId, tokenId, slug } = await writableCreditor(c);
    const draft = c.req.raw.body ? await readSubmissionDraft(c) : undefined;
    const submission = await service.submit({
      workspaceDb,
      rosterId,
      tokenId,
      draft,
      lateSupplementAcknowledged: draft?.lateSupplementAcknowledged === true,
    });
    return c.json({ ok: true, submission, ...await announcementContext(workspaceDb, slug) });
  });

  routes.post("/api/claims-portal/:slug/:token/submission/supplement", verifyWrite, async (c) => {
    const { workspaceDb, rosterId } = await writableCreditor(c);
    const body = readJsonBody(await c.req.json().catch(() => null));
    const supplement = await service.addCreditorSupplementReply({
      workspaceDb,
      rosterId,
      body: typeof body.body === "string" ? body.body : "",
      requestId: body.requestId,
      attachmentIds: body.attachmentIds,
    });
    return c.json({ ok: true, supplement });
  });

  routes.post("/api/claims-portal/:slug/:token/attachments", verifyWrite, async (c) => {
    const { workspaceDb, rosterId } = await writableCreditor(c);

    return upload(c, workspaceDb, rosterId);
  });

  async function upload(c: Context<AppBindings>, workspaceDb: string, rosterId: string,
    paper?: { actor: string; submission: string; addition?: boolean }, callerDb?: ClaimsQueryable) {
    // 缺附件存储配置时先 fail-closed，不把 multipart/字节体读入内存再 501。
    service.assertAttachmentStorageConfigured();
    const contentType = c.req.header("content-type") ?? "";
    const multipart = contentType.toLowerCase().startsWith("multipart/form-data");
    const maxRequestBytes = multipart ? MAX_MULTIPART_ATTACHMENT_REQUEST_BYTES : MAX_JSON_ATTACHMENT_REQUEST_BYTES;
    const length = Number(c.req.header("content-length"));
    if (length > maxRequestBytes) {
      throw new HttpError(413, "attachment-too-large", "单个附件不得超过 20MB");
    }
    const declaredBytes = Number.isSafeInteger(length) && length > 0 ? length : 0;
    await service.assertUploadDiskHeadroom(declaredBytes);

    let attachmentType: unknown;
    let fileName: unknown;
    let mime: unknown;
    let byteSize: unknown;
    let bytes: Uint8Array | undefined;

    if (multipart) {
      const parts = await readMultipartAttachment(c.req.raw);
      const field = (name: string) => {
        const part = parts.get(name);
        return part?.isText ? part.text : undefined;
      };
      attachmentType = field("attachmentType") ?? field("attachment_type");
      const declaredMime = field("contentType") ?? field("content_type");
      const file = parts.get("file");
      if (file?.isFile) {
        fileName = file.filename;
        mime = file.headers["content-type"] ?? declaredMime;
        bytes = file.bytes;
        byteSize = file.size;
      } else {
        fileName = field("fileName") ?? field("file_name");
        mime = declaredMime;
        byteSize = field("byteSize") ?? field("byte_size");
      }
    } else {
      const body = readJsonBody(await c.req.json().catch(() => null));
      attachmentType = body.attachmentType ?? body.attachment_type;
      fileName = body.fileName ?? body.file_name;
      mime = body.contentType ?? body.content_type;
      byteSize = body.byteSize ?? body.byte_size;
      if (typeof body.bytesBase64 === "string") {
        bytes = Uint8Array.from(Buffer.from(body.bytesBase64, "base64"));
        byteSize = bytes.byteLength;
      }
    }

    const attachment = await service.uploadBytes({
      ...(paper ? { paper } : {}),
      callerDb,
      idempotencyKey: c.req.header("Idempotency-Key"),
      workspaceDb,
      rosterId,
      attachmentType,
      fileName,
      contentType: mime,
      byteSize,
      bytes,
    });
    return c.json({ ok: true, attachment });
  }

  // ── 管理人：OIDC + workspace admin ────────────────────────────────────

  async function withPaperCaller<T>(token: string, run: (db: ClaimsQueryable) => Promise<T>) {
    const caller = await (options.openCallerSession ?? createCallerSession)(token, { logQueries: false });
    try {
      return await run({ query: (sql, vars) => caller.query(sql, vars).collect() });
    } finally {
      await closeSurrealBounded(caller);
    }
  }

  async function checkManager(user: AppBindings["Variables"]["user"], slug: string, workspaceDb: string, allowReadOnly?: true) {
    assertAdminScope(user, workspaceDb);
    // 和导出一致，按用户、工作区及当前管理员身份复核。成员变更后不沿用签发时的资格。
    if (!await scope.hasCurrentAdminScope({ subject: user.subject, workspaceSlug: slug, dbName: workspaceDb, ...(allowReadOnly ? { allowReadOnly } : {}) })) {
      throw new HttpError(403, "claims-portal-scope-mismatch", "需要目标工作区的 admin 身份");
    }
  }

  async function withClerk<T>(user: AppBindings["Variables"]["user"], slug: string, db: string,
    run: (session: ClaimsQueryable) => Promise<T>) {
    if (user.raw.ac !== "participant" || user.raw.db !== db) throw noPaperTask();
    const current = await scope.resolveCollaborationScope?.({ subject:user.subject, workspaceSlug:slug, dbName:db });
    if (current?.kind !== "participant" || current.scope.db !== db) throw noPaperTask();
    await options.assertWorkspaceWritable?.(db);
    return withPaperCaller(user.rawToken, run);
  }

  routes.post("/api/workspaces/:slug/claims-portal/paper", requireUser(), bodyLimit({ maxSize: 256 * 1024 }), async c => {
    const user = c.var.user;
    const slug = c.req.param("slug");
    const db = await service.resolveWorkspaceDb(slug);
    const body = readJsonBody(await c.req.json().catch(() => null));
    if (user.raw.ac === "participant") {
      return withClerk(user,slug,db,async session => {
        if (body.action === "tasks") return c.json(await paperTasks(session,false));
        if (body.action !== "read" && body.action !== "submit" && body.action !== "begin") throw noPaperTask();
        const task = await requirePaperTask(session,user.subject,body.rosterId,body.task);
        const result = await service.paper(db,user.subject,String(user.raw.name || user.subject).slice(0,128),
          {...body,includeHistory:false},task);
        if (body.action==="read") await requirePaperTask(session,user.subject,body.rosterId,task);
        return c.json(result);
      });
    }
    await checkManager(user, slug, db, body.action === "history" ? true : undefined);
    if (body.action !== "history") await options.assertWorkspaceWritable?.(db);
    if (body.action === "tasks") return c.json(await withPaperCaller(user.rawToken, session => paperTasks(session,true)));
    if (body.action === "assign" || body.action === "withdraw") {
      return c.json(await withPaperCaller(user.rawToken, session => managePaperTasks(session,user.subject,body)));
    }
    const name = typeof user.raw.name === "string" && user.raw.name.trim() ? user.raw.name.slice(0, 128) : user.subject;
    if (body.action === "verify" || body.action === "history" || body.action === "add" || body.action === "dispose") {
      return c.json(await withPaperCaller(user.rawToken, session => paperIntake(session, user.subject, name, body, Date.now())));
    }
    return c.json(await service.paper(db, user.subject, name, body));
  });

  routes.post("/api/workspaces/:slug/claims-portal/paper/:roster/:submission/attachments", requireUser(), async c => {
    const { slug, roster, submission } = c.req.param();
    const db = await service.resolveWorkspaceDb(slug);
    if (c.var.user.raw.ac === "participant") {
      const actor = c.var.user.subject;
      if (c.req.query("addition") || !submission.startsWith("claim_submission:")) throw noPaperTask();
      return withClerk(c.var.user,slug,db,async session => {
        const task = await requirePaperTask(session,actor,roster,c.req.query("task"));
        const result = await upload(c,db,roster,{actor,submission});
        await requirePaperTask(session,actor,roster,task);
        return result;
      });
    }
    await checkManager(c.var.user, slug, db);
    await options.assertWorkspaceWritable?.(db);
    if (!/^creditor_roster:[^:\s]+$/u.test(roster) || !submission.startsWith("claim_submission:")) {
      throw new HttpError(400, "paper-invalid", "请核对名册和申报记录");
    }
    const paper = { actor: c.var.user.subject, submission };
    if (c.req.query("addition") === "1") {
      return withPaperCaller(c.var.user.rawToken, session => upload(c, db, roster, {...paper, addition:true}, session));
    }
    return upload(c, db, roster, paper);
  });

  routes.post("/api/workspaces/:slug/claims-portal/workbook", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    await options.assertWorkspaceWritable?.(workspaceDb);
    const caller = await (options.openCallerSession ?? createCallerSession)(c.var.user.rawToken, { logQueries: false });
    try {
      return c.json(await ensureClaimsWorkbook({ query: (sql, vars) => caller.query(sql, vars).collect() },
        workspaceDb, options.systemWorkbookSession));
    } finally {
      await closeSurrealBounded(caller);
    }
  });

  routes.post("/api/workspaces/:slug/claims-portal/tokens", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    await options.assertWorkspaceWritable?.(workspaceDb);
    const body = readJsonBody(await c.req.json().catch(() => null));
    const rosterId = typeof body.rosterId === "string"
      ? body.rosterId
      : typeof body.roster_id === "string"
        ? body.roster_id
        : "";
    if (!rosterId) {
      throw new HttpError(400, "claims-roster-id-required", "请选择要发放申报链接的债权人");
    }
    const minted = await service.mintToken({
      workspaceDb,
      slug,
      rosterId,
      createdBy: c.var.user.subject,
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      tokenPlaintext: minted.tokenPlaintext,
      tokenId: minted.tokenId,
      portalPath: minted.portalPath,
      status: minted.status,
    });
  });

  routes.post("/api/workspaces/:slug/claims-portal/tokens:batch", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    await options.assertWorkspaceWritable?.(workspaceDb);
    const body = readJsonBody(await c.req.json().catch(() => null));
    const origin = portalLinkOrigin(c.req.header("origin"), c.req.url);
    const issued = await service.mintTokenBatch({
      workspaceDb, slug, rosterIds: body.rosterIds, createdBy: c.var.user.subject,
    });
    const lines = issued.map((row) => [row.name, row.identityCode, `${origin}${row.portalPath}`].map(claimCsvCell).join(","));
    return c.body(`\uFEFF名称,识别码,链接\r\n${lines.join("\r\n")}\r\n`, 200, {
      "Cache-Control": "no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="claims-portal-links.csv"',
    });
  });

  routes.delete("/api/workspaces/:slug/claims-portal/tokens/:tokenId", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    await options.assertWorkspaceWritable?.(workspaceDb);
    await service.revokeToken({ workspaceDb, tokenId: c.req.param("tokenId"), actor: c.var.user.subject });
    return c.json({ ok: true });
  });

  routes.get("/api/workspaces/:slug/claims-portal/tokens", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    const tokens = await service.listTokens({ workspaceDb });
    return c.json({ ok: true, tokens });
  });

  routes.get("/api/workspaces/:slug/claims-portal/submissions", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const workspaceDb = await service.resolveWorkspaceDb(slug);
    await checkManager(c.var.user, slug, workspaceDb);
    const submissions = await service.managerListSubmissions({ workspaceDb });
    return c.json({ ok: true, submissions });
  });

  routes.get(
    "/api/workspaces/:slug/claims-portal/attachments/:attachmentId/download",
    requireUser(),
    async (c) => {
      const slug = c.req.param("slug");
      const attachmentId = c.req.param("attachmentId");
      const workspaceDb = await service.resolveWorkspaceDb(slug);
      await checkManager(c.var.user, slug, workspaceDb);
      const downloaded = await service.managerDownload({ workspaceDb, attachmentId });
      // 远端读取可能耗时，返回首字节前再次确认；无需写权限。
      await checkManager(c.var.user, slug, workspaceDb);
      return new Response(downloaded.body, {
        status: 200,
        headers: {
          "content-type": downloaded.contentType,
          "content-length": String(downloaded.byteSize),
          "content-disposition": attachmentDisposition(downloaded.fileName),
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
        },
      });
    },
  );

  return routes;
}
