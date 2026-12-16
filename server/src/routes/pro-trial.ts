import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { RecordId, StringRecordId } from "surrealdb";
import type { AppBindings } from "../hono-types";
import { requireOidc } from "../middleware/oidc";
import { requirePlatformOperator } from "../ops/operator-auth";
import { HttpError } from "../http-error";
import { getRootDatabaseSession } from "../db/root-connection";
import type { ProTrialService } from "../workspaces/pro-trial";
import type { ProTrialJobs } from "../workspaces/pro-trial-jobs";
import { setTrialEligibility } from "../workspaces/pro-trial-store";
import { ProTrialObservation } from "../ops/pro-trial-observation";
import { readRuntimeVersion } from "../ops/runtime-version";

const startSchema = z.object({ accountKey: z.string().min(1).max(200), name: z.string().trim().min(1).max(80),
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/), key: z.string().min(1).max(128), offerRevision: z.string().startsWith("pro_trial_revision:") }).strict();
const configSchema = z.object({ revisionKey: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), productRevision: z.string().startsWith("product_plan_revision:"),
  researchRate: z.number().int().positive(), rateRevision: z.number().int().min(2), reminderHours: z.array(z.number().int().min(1).max(167)).max(10), fixture: z.boolean(), enabled: z.boolean().default(true), reason: z.string().trim().min(1).max(1000) }).strict();
const eligibilitySchema = z.object({ accountKey: z.string().min(1).max(200), enabled: z.boolean(), reason: z.string().trim().min(1).max(1000) }).strict();

export function requireTrialObserver(options: Parameters<typeof requirePlatformOperator>[1] = {}): MiddlewareHandler<AppBindings> {
  const authorize = requirePlatformOperator("subscription.manage", options);
  return async (c, next) => {
    try { await authorize(c, next); } catch (error) {
      if (error instanceof HttpError && error.code === "oidc-ops-audience-invalid") {
        throw new HttpError(403, "trial-observation-operator-required", "只读核定需要运营会话");
      }
      throw error;
    }
  };
}

const accountReadSchema = z.object({ accountKey: z.string().trim().min(1).max(200), subject: z.string().trim().min(1).max(200) }).strict();

export function createProTrialRoutes(service: Pick<ProTrialService, "accounts" | "preview" | "start" | "status" | "reminder">, requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
  observation: Pick<ProTrialObservation, "configuration" | "account"> = new ProTrialObservation(), observer: () => MiddlewareHandler<AppBindings> = requireTrialObserver,
  runtimeVersion: typeof readRuntimeVersion = readRuntimeVersion,
  jobs?: Pick<ProTrialJobs, "submit" | "status">) {
  return new Hono<AppBindings>()
    .get("/api/ops/pro-trial/configuration", observer(), async c => {
      c.header("Cache-Control", "no-store");
      return c.json(await observation.configuration());
    })
    .get("/api/ops/pro-trial/eligibility", observer(), async c => {
      const parsed = accountReadSchema.safeParse(c.req.query());
      if (!parsed.success) throw new HttpError(400, "trial-observation-input-invalid", "须指定计费账户与待核定成员，不能列出账户");
      c.header("Cache-Control", "no-store");
      return c.json(await observation.account(parsed.data.accountKey, parsed.data.subject));
    })
    .get("/api/ops/runtime-version", observer(), async c => {
      c.header("Cache-Control", "no-store");
      return c.json(await runtimeVersion());
    })
    .get("/api/workspaces/:slug/pro-trial/reminder", requireUser(), async c => {
      c.header("Cache-Control", "private, no-store");
      return c.json(await service.reminder(c.var.user.subject, c.req.param("slug")));
    })
    .get("/api/workspaces/:slug/pro-trial", requireUser(), async c => c.json(await service.status(c.var.user.subject, c.req.param("slug"))))
    .get("/api/pro-trial/accounts", requireUser(), async c => c.json(await service.accounts(c.var.user.subject)))
    .get("/api/pro-trial/preview", requireUser(), async c => c.json(await service.preview(c.var.user.subject, c.req.query("accountKey") ?? "", c.req.query("key"))))
    .get("/api/pro-trial/jobs/:id", requireUser(), async c => {
      c.header("Cache-Control", "no-store");
      const id = c.req.param("id");
      if (!jobs || !/^[a-f0-9]{64}$/.test(id)) throw new HttpError(404, "trial-job-not-found", "开通任务不存在或不可访问");
      return c.json(await jobs.status(c.var.user.subject, id));
    })
    .post("/api/pro-trial/start", requireUser(), async c => {
      const parsed = startSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new HttpError(400, "trial-input-invalid", "试用请求无效，时长与商品版本由服务端配置决定");
      const input = { ...parsed.data, subject: c.var.user.subject, email: c.var.user.email ?? "" };
      const asyncMode = c.req.query("mode") === "async";
      if (!jobs) {
        if (!asyncMode) return c.json(await service.start(input));
        throw new HttpError(503, "trial-jobs-unavailable", "试用任务暂不可用");
      }
      const accepted = await jobs.submit(input);
      c.header("Location", `/api/pro-trial/jobs/${accepted.jobId}`);
      c.header("Cache-Control", "no-store");
      if (asyncMode) return c.json(accepted, 202);
      const until = performance.now() + 5_000;
      do {
        const status = await jobs.status(input.subject, accepted.jobId);
        if (status.state === "succeeded") return c.json(status.result);
        if (status.state === "failed") {
          throw new HttpError(status.error.status, status.error.code, status.error.message, { retryable: status.error.retryable });
        }
        await Bun.sleep(250);
      } while (!c.req.raw.signal.aborted && performance.now() < until);
      throw new HttpError(409, "trial-provisioning", "试用正在交付，请查询任务进度", accepted);
    })
    .post("/api/ops/pro-trial/configuration", requirePlatformOperator("subscription.manage"), async c => {
      const parsed = configSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new HttpError(400, "trial-configuration-invalid", "试用配置无效");
      const v = parsed.data;
      const db = await getRootDatabaseSession("_system");
      await db.query(`BEGIN;
        LET $existing = (SELECT * FROM ONLY $id);
        IF $existing = NONE { CREATE $id CONTENT {
          product_revision: $product, duration_days: 7, research_rate: $rate, rate_revision: $rateRevision, reminder_hours: $hours, fixture: $fixture,
          approved_by: $subject, approval_reason: $reason
        }; } ELSE {
          IF $existing.product_revision != $product OR $existing.reminder_hours != $hours OR $existing.fixture != $fixture OR $existing.research_rate != $rate OR $existing.rate_revision != $rateRevision {
            THROW "trial-configuration-conflict";
          };
        };
        UPSERT pro_trial_configuration:current CONTENT { revision: $id, enabled: $enabled, updated_by: $subject };
        COMMIT;`, { id: new RecordId("pro_trial_revision", v.revisionKey), product: new StringRecordId(v.productRevision),
          rate: v.researchRate, rateRevision: v.rateRevision, hours: v.reminderHours, fixture: v.fixture, enabled: v.enabled, reason: v.reason, subject: c.var.user.subject });
      return c.json({ revision: `pro_trial_revision:${v.revisionKey}` });
    })
    .post("/api/ops/pro-trial/eligibility", requirePlatformOperator("subscription.manage"), async c => {
      const parsed = eligibilitySchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new HttpError(400, "trial-eligibility-invalid", "资格请求无效");
      await setTrialEligibility(await getRootDatabaseSession("_system"), { ...parsed.data, subject: c.var.user.subject });
      return c.json({ ok: true });
    });
}
