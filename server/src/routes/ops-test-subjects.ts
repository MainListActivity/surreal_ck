import { Hono } from "hono";
import { DateTime, StringRecordId } from "surrealdb";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";
import { requirePlatformOperator } from "../ops/operator-auth";
import { getRootDatabaseSession, removeRootWorkspaceDatabase } from "../db/root-connection";
import {
  findTestSubject,
  isExpired,
  type Queryable,
} from "../test-subjects/store";
import { computeTestSubjectPreflight, lookupSubjectsByEmail } from "../test-subjects/preflight";
import { markTestSubjectPurgeFailure, markTestSubjectPurgeStep, purgeTestSubject, purgeTestWorkspace, type TestSubjectPurgeStep, type TestSubjectReaperDeps } from "../test-subjects/reaper";
import { createIdpAdminClientFromEnv, createIdpDisableUser } from "../invitations/idp-admin-client";
import { createPlatformSecretStore } from "../platform/secret-store";
import type { WorkspaceCreator } from "../workspaces/create-workspace";
import { env } from "../env";
import { previewExpiry, parseExpiryHolds } from "../test-kit/expiry-plan";
import { toSurrealNone, dateTimeTimestamp } from "../db/surreal-values";
import { isProtectedFixtureEmail, normalizeProtectedEmails } from "../test-kit/protected-fixtures";

const CONTENT_CAPABILITIES = [
  "content.read",
  "content.submit",
  "content.publish",
  "content.source.manage",
] as const;

const putSchema = z.object({
  email: z.string().email().optional(),
  expiresAt: z.string().datetime(),
  origin: z.string().min(1).optional(),
  contentCapabilities: z.array(z.enum(CONTENT_CAPABILITIES)).optional(),
  /** 预检有 warnings 时必须原样回传 preflight.confirmationPhrase。 */
  confirm: z.string().optional(),
});

const MAX_TEST_TTL_MS = 31 * 24 * 60 * 60 * 1000;

function rows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
  return result[0] as Record<string, unknown>[];
}

const WORKSPACE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;

export function createOpsTestSubjectsRoutes(input: Readonly<{
  requireOperator?: () => MiddlewareHandler<AppBindings>;
  getSystemDb?: () => Promise<Queryable>;
  dropDatabase?: (dbName: string) => Promise<void>;
  now?: () => Date;
  /** 代办开通 createWorkspace（app.ts 注入真实 creator；测试注入替身）。 */
  workspaceCreator?: WorkspaceCreator;
  previewIdp?: (subject: string) => Promise<boolean>;
  /** 测试 workspace 的容量修订，缺省取服务端配置。 */
  quotaPlanRevisionId?: string;
}> = {}) {
  const requireOperator = input.requireOperator ?? (() => requirePlatformOperator("test.manage"));
  const getSystemDb = input.getSystemDb ?? (() => getRootDatabaseSession("_system"));
  const now = input.now ?? (() => new Date());

  const reaperDeps = async (allowProtectedPurge = false): Promise<TestSubjectReaperDeps> => {
    const idpSource = createIdpAdminClientFromEnv({
      secretStore: createPlatformSecretStore(env.PLATFORM_SECRET_KEY),
    });
    return {
      systemDb: await getSystemDb(),
      dropDatabase: input.dropDatabase ?? removeRootWorkspaceDatabase,
      protectedEmails: env.TEST_KIT_PROTECTED_EMAILS,
      allowProtectedPurge,
      disableIdpUser: createIdpDisableUser(idpSource),
      findIdpUserByEmail: async (email) => {
        const idp = await idpSource();
        if (!idp) throw new Error("IdP provision token 未配置");
        return idp.findUserByEmail(email);
      },
      workspaceDb: async (dbName) => await getRootDatabaseSession(dbName),
      now,
    };
  };

  const routes = new Hono<AppBindings>()
    .post("/api/ops/test-material/expiry-preview", requireOperator(), async (c) => {
      c.header("Cache-Control", "no-store");
      if (c.get("platformOperator")?.kind!=="human") throw new HttpError(403,"expiry-preview-human-only","仅限人工运营核对");
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body.protectedSlugs !== "string" || body.protectedSlugs.length > 8192)
        throw new HttpError(400,"expiry-preview-invalid","请填写本轮保留的合成工作区名");
      let protectedSlugs: string[];
      try {protectedSlugs = parseExpiryHolds([env.TEST_KIT_EXPIRY_PROTECTED_SLUGS,body.protectedSlugs].filter(Boolean).join(","));}
      catch {throw new HttpError(400,"expiry-preview-invalid","保留名单格式无效");}
      if (!protectedSlugs.length) throw new HttpError(400,"expiry-preview-no-holds","请先提供共享夹具的保留名单");
      const source = createIdpAdminClientFromEnv({ secretStore: createPlatformSecretStore(env.PLATFORM_SECRET_KEY) });
      let client: Awaited<ReturnType<typeof source>> | undefined;
      const verify = input.previewIdp ?? (async (subject:string) => {
        if (client === undefined) client=await source();
        if (!client) throw new Error("expiry_preview_unavailable");
        return client.testKitExpiry(subject);
      });
      return c.json(await previewExpiry({ db: await getSystemDb(), now:now(), wsDb:getRootDatabaseSession, protectedSlugs,
        protectedSubjects:env.TEST_KIT_MONITOR_SUBJECTS ?? [], protectedEmails:env.TEST_KIT_PROTECTED_EMAILS ?? [],
        idp: async (s,write) => { if (write) throw new Error("expiry_preview_unavailable"); return verify(s); },
      }));
    })
    .put("/api/ops/test-subjects/:subject", requireOperator(), async (c) => {
      const subject = c.req.param("subject").trim();
      if (!subject) throw new HttpError(400, "test-subject-subject-required", "subject is required");

      const parsed = putSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        throw new HttpError(400, "test-subject-invalid-body", "请求体无效");
      }
      const body = parsed.data;
      const expiresMs = Date.parse(body.expiresAt);
      const nowMs = now().getTime();
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || expiresMs > nowMs + MAX_TEST_TTL_MS) {
        throw new HttpError(400, "test-subject-expires-out-of-range", "expiresAt 必须在当前时间后 31 天内");
      }

      const db = await getSystemDb();
      // 只读预检：硬拒绝（正式运营主体、共享工作区 owner/admin）与需确认的后果
      // （单成员工作区将排入到期删除、共享工作区成员索引到期删除、个人计费账户）。
      const preflight = await computeTestSubjectPreflight(db, subject);
      if (preflight.blockers.length > 0) {
        const blocker = preflight.blockers[0]!;
        return c.json({ error: `test-subject-conflict-${blocker.code}`, message: blocker.message, preflight }, 409);
      }
      if (preflight.requiresConfirmation && body.confirm !== preflight.confirmationPhrase) {
        return c.json({
          error: "test-subject-confirmation-required",
          message: `登记会产生不可逆后果，需在 confirm 中原样填写「${preflight.confirmationPhrase}」`,
          preflight,
        }, 409);
      }

      await db.query(
        `INSERT INTO test_subject { subject: $subject, email: $email, expires_at: $expiresAt, origin: $origin }
         ON DUPLICATE KEY UPDATE
           email = $email, expires_at = $expiresAt, origin = $origin, updated_at = time::now();`,
        {
          subject,
          email: toSurrealNone(body.email ?? null),
          expiresAt: new DateTime(new Date(expiresMs)),
          origin: toSurrealNone(body.origin ?? null),
        },
      );

      if (body.contentCapabilities !== undefined && body.contentCapabilities.length > 0) {
        for (const capability of body.contentCapabilities) {
          if (!CONTENT_CAPABILITIES.includes(capability)) {
            throw new HttpError(400, "test-subject-capability-invalid", `不允许的能力 ${capability}`);
          }
        }
        await db.query(
          `INSERT INTO platform_operator { subject: $subject, display_name: $displayName, status: "active", kind: "agent" }
           ON DUPLICATE KEY UPDATE display_name = $displayName, updated_at = time::now();`,
          { subject, displayName: `测试主体 ${subject.slice(0, 12)}` },
        );
        // SELECT VALUE id 直接把 record id 作为行返回（不是 {id} 对象）。
        const operator = rows(await db.query(
          `SELECT VALUE id FROM platform_operator WHERE subject = $subject LIMIT 1;`,
          { subject },
        ))[0];
        for (const capability of body.contentCapabilities) {
          await db.query(
            `INSERT INTO platform_operator_capability { operator: $operator, capability: $capability, status: "active", granted_by_subject: "test-subject-api" }
             ON DUPLICATE KEY UPDATE status = "active", updated_at = time::now();`,
            { operator, capability },
          );
        }
      }

      // 回填：唯一成员是该 subject 的既有 workspace 标记到期清理字段（与预检同一判定）。
      for (const workspace of preflight.workspaces) {
        if (!workspace.wouldBeMarked) continue;
        await db.query(
          `UPDATE $wid SET test_expires_at = $expiresAt, test_origin = $origin;`,
          { wid: new StringRecordId(workspace.id), expiresAt: new DateTime(new Date(expiresMs)), origin: toSurrealNone(body.origin ?? null) },
        );
      }

      const stored = await findTestSubject(db, subject);
      return c.json({
        subject: stored?.subject ?? subject,
        expiresAt: stored?.expires_at ?? body.expiresAt,
        origin: stored?.origin ?? null,
        email: stored?.email ?? null,
      });
    })
    .get("/api/ops/test-subjects/lookup", requireOperator(), async (c) => {
      const email = (c.req.query("email") ?? "").trim();
      if (!z.string().email().safeParse(email).success) {
        throw new HttpError(400, "test-subject-lookup-email-invalid", "email 无效");
      }
      const db = await getSystemDb();
      return c.json({ email, subjects: await lookupSubjectsByEmail(db, email) });
    })
    .get("/api/ops/test-subjects/:subject/preflight", requireOperator(), async (c) => {
      const subject = c.req.param("subject").trim();
      if (!subject) throw new HttpError(400, "test-subject-subject-required", "subject is required");
      const db = await getSystemDb();
      return c.json(await computeTestSubjectPreflight(db, subject));
    })
    .get("/api/ops/test-subjects", requireOperator(), async (c) => {
      const db = await getSystemDb();
      const subjects = rows(await db.query(
        `SELECT subject, email, expires_at, origin, purge_in_progress, purge_step, purge_error, purge_updated_at FROM test_subject ORDER BY expires_at;`,
      ));
      const list = [] as Record<string, unknown>[];
      for (const row of subjects) {
        const workspaces = rows(await db.query(
          `SELECT VALUE workspace.slug FROM user_workspace_index WHERE subject = $subject;`,
          { subject: row.subject },
        ));
        list.push({
          subject: row.subject,
          email: row.email ?? null,
          expiresAt: row.expires_at,
          origin: row.origin ?? null,
          expired: isExpired({ expires_at: String(row.expires_at) }, now()),
          purgeInProgress: row.purge_in_progress === true,
          purgeStep: row.purge_step ?? null,
          purgeError: row.purge_error ?? null,
          purgeUpdatedAt: row.purge_updated_at ?? null,
          workspaces,
        });
      }
      return c.json({ subjects: list });
    })
    .delete("/api/ops/test-subjects/:subject", requireOperator(), async (c) => {
      const subject = c.req.param("subject").trim();
      const db = await getSystemDb();
      const force = c.req.query("force") === "true";
      const storedSubject = await findTestSubject(db, subject);
      if (!force && isProtectedFixtureEmail(storedSubject?.email, normalizeProtectedEmails(env.TEST_KIT_PROTECTED_EMAILS))) {
        throw new HttpError(409, "test-subject-protected-fixture", "该主体属于受保护夹具；如确需销毁，必须显式加 force=true");
      }
      const deps = await reaperDeps(force);

      let purgeStep: TestSubjectPurgeStep = "mark";
      try {
        await markTestSubjectPurgeStep(db, subject, purgeStep);
        purgeStep = "workspace_purge";
        await markTestSubjectPurgeStep(db, subject, purgeStep);
        const workspaces = rows(await db.query(
          `SELECT VALUE workspace FROM user_workspace_index WHERE subject = $subject;`,
          { subject },
        ));
        let workspacesPurged = 0;
        let workspacesSkipped = 0;
        for (const ref of workspaces) {
          const outcome = await purgeTestWorkspace(deps, String(ref));
          if (outcome === "purged") workspacesPurged += 1;
          else workspacesSkipped += 1;
        }
        purgeStep = "subject_purge";
        await markTestSubjectPurgeStep(db, subject, purgeStep);
        const { idpDisabled } = await purgeTestSubject(deps, subject);
        return c.json({ subject, workspacesPurged, workspacesSkipped, idpDisabled });
      } catch (error) {
        await markTestSubjectPurgeFailure(db, subject, purgeStep, error).catch(() => {});
        throw error;
      }
    })
    .post("/api/ops/test-subjects/:subject/workspaces", requireOperator(), async (c) => {
      const subject = c.req.param("subject").trim();
      const db = await getSystemDb();
      const stored = await findTestSubject(db, subject);
      if (stored === null) {
        throw new HttpError(404, "test-subject-not-found", "该 subject 不是测试主体");
      }
      if (isExpired(stored, now())) {
        throw new HttpError(409, "test-subject-expired", "测试主体已到期，不能新建 workspace");
      }

      const parsed = z.object({
        slug: z.string().regex(WORKSPACE_SLUG_RE, "slug must be lowercase kebab-case"),
        name: z.string().trim().min(1).max(80),
      }).safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        throw new HttpError(400, "test-subject-workspace-invalid-body", "请求体无效");
      }
      const { slug, name } = parsed.data;

      // 幂等：同 subject 已有同 slug → 返回已有；slug 被其他人占 → 409。
      const existing = rows(await db.query(
        `SELECT id, slug, db_name, owner_subject, test_expires_at, status FROM workspace WHERE slug = $slug LIMIT 1;`,
        { slug },
      ))[0];
      if (existing !== undefined) {
        if (String(existing.owner_subject) !== subject) {
          throw new HttpError(409, "test-subject-workspace-slug-taken", "该 slug 已被其他主体占用");
        }
        if (existing.status !== "provisioning" && existing.status !== "provisioning_error") return c.json({
          slug: String(existing.slug),
          dbName: String(existing.db_name),
          testExpiresAt: dateTimeTimestamp(existing.test_expires_at) > 0
            ? new Date(dateTimeTimestamp(existing.test_expires_at)).toISOString()
            : null,
          created: false,
        });
      }

      if (input.workspaceCreator === undefined) {
        throw new HttpError(500, "test-subject-workspace-creator-missing", "workspace creator 未注入");
      }
      const revisionId = input.quotaPlanRevisionId
        ?? env.TEST_SUBJECT_QUOTA_PLAN_REVISION;
      const created = await input.workspaceCreator.createWorkspace({
        operationId: `test-subject-workspace:${JSON.stringify([subject, slug, name])}`,
        subject,
        email: stored.email ?? "",
        name,
        slug,
        resourceSource: {
          planKey: "trial",
          sourceKind: "manual",
          revisionId,
        },
      });

      if (created.kind === "slug-conflict") {
        // 并发/既有占用：重读以判定归属。
        const raced = rows(await db.query(
          `SELECT id, slug, db_name, owner_subject, test_expires_at, status FROM workspace WHERE slug = $slug LIMIT 1;`,
          { slug },
        ))[0];
        if (raced !== undefined && raced.status !== "provisioning" && raced.status !== "provisioning_error" && String(raced.owner_subject) === subject) {
          return c.json({
            slug: String(raced.slug),
            dbName: String(raced.db_name),
            testExpiresAt: dateTimeTimestamp(raced.test_expires_at) > 0
              ? new Date(dateTimeTimestamp(raced.test_expires_at)).toISOString()
              : null,
            created: false,
          });
        }
        throw new HttpError(409, "test-subject-workspace-slug-taken", "该 slug 已被其他主体占用");
      }
      if (created.kind !== "created" && created.kind !== "scope-update-failed") {
        throw new HttpError(502, `test-subject-workspace-${created.code ?? "provisioning-failed"}`,
          created.message ?? "workspace 供应失败");
      }

      const ws = rows(await db.query(
        `SELECT db_name, test_expires_at FROM workspace WHERE slug = $slug LIMIT 1;`,
        { slug },
      ))[0];
      const testExpiresAt = ws?.test_expires_at;
      return c.json({
        slug,
        dbName: created.kind === "created" ? created.dbName : String(ws?.db_name ?? ""),
        testExpiresAt: dateTimeTimestamp(testExpiresAt) > 0
          ? new Date(dateTimeTimestamp(testExpiresAt)).toISOString()
          : null,
        created: true,
      }, 201);
    })
;

  routes.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as never);
    }
    console.error("[ops-test-subjects] unexpected error", {
      message: error instanceof Error ? error.message : String(error),
    });
    return c.json({ error: "internal_error" }, 500);
  });
  return routes;
}
