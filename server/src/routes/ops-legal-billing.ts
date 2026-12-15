import type { PlatformOperatorCapability } from "@surreal-ck/shared/native-quota";
import { PRIVACY_DECISIONS, PRIVACY_JURISDICTIONS, PRIVACY_REQUEST_KINDS } from "@surreal-ck/shared/ops-legal-billing";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { DateTime, StringRecordId } from "surrealdb";
import { z } from "zod";
import { paddleHostedEnvironment, type PaddleEnvironment } from "../billing/paddle-api";
import { claimPaddlePurchase } from "../billing/paddle-claim";
import { getRootDatabaseSession } from "../db/root-connection";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import {
  changeHostedRetention, findHostedWorkspaces, findPaddleClaimTargets, listPendingPaddleClaims, listPrivacyRequests, previewHostedRetention,
  recordPrivacyResponse, registerPrivacyRequest, type OpsControlDb,
} from "../ops/legal-billing";
import { requirePlatformOperator } from "../ops/operator-auth";

const instant = z.iso.datetime({ offset: true }).transform((value) => new DateTime(value));
const recordId = (table: "privacy_request" | "workspace" | "billing_account") =>
  z.string().trim().max(256).refine((value) => value.startsWith(`${table}:`) && value.length > table.length + 1)
    .transform((value) => new StringRecordId(value));
const evidenceRef = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/u);
const privacyRegistration = z.strictObject({
  caseKey: z.uuid(),
  kind: z.enum(PRIVACY_REQUEST_KINDS),
  jurisdiction: z.enum(PRIVACY_JURISDICTIONS),
  receivedAt: instant,
  originalRequestId: recordId("privacy_request").optional(),
}).refine((input) => (input.kind === "appeal") === (input.originalRequestId !== undefined));
const privacyResponse = z.strictObject({
  id: recordId("privacy_request"),
  respondedAt: instant,
  decision: z.enum(PRIVACY_DECISIONS),
  responseSummaryRef: evidenceRef,
});
const offsetParam = z.coerce.number().int().nonnegative().default(0);
const hostedWorkspaceRevision = { workspaceId: recordId("workspace"), expectedUpdatedAt: instant };
const hostedChange = z.discriminatedUnion("action", [
  z.strictObject({ ...hostedWorkspaceRevision, action: z.literal("register"), endedAt: instant, exportHandoffRef: evidenceRef, confirmed: z.literal(true) }),
  z.strictObject({ ...hostedWorkspaceRevision, action: z.literal("clear") }),
  z.strictObject({ ...hostedWorkspaceRevision, action: z.literal("set_hold"), hold: z.boolean() }),
]);
const paddleClaim = z.strictObject({
  subscriptionId: z.string().max(128).regex(/^sub_[a-z0-9]+$/u),
  customerId: z.string().max(128).regex(/^ctm_[a-z0-9]+$/u),
  workspaceId: recordId("workspace"),
  billingAccountId: recordId("billing_account"),
  confirmed: z.literal(true),
});

function parse<S extends z.ZodType>(schema: S, input: unknown, message: string): z.output<S> {
  const validated = schema.safeParse(input);
  if (!validated.success) throw new HttpError(400, "ops-legal-billing-input-invalid", message);
  return validated.data;
}

function requirePaddleHostedEnvironment(): PaddleEnvironment {
  const environment = paddleHostedEnvironment();
  if (!environment) {
    throw new HttpError(409, "paddle-sandbox-required", "订阅认领仅在 Paddle 沙箱配置下可用");
  }
  return environment;
}

export function createOpsLegalBillingRoutes(options: {
  getDb?: () => Promise<OpsControlDb>;
  requireOperator?: (capability: PlatformOperatorCapability) => MiddlewareHandler<AppBindings>;
} = {}) {
  const getDb = options.getDb ?? (() => getRootDatabaseSession("_system"));
  const requireOperator = options.requireOperator ?? requirePlatformOperator;
  function requireHuman(capability: PlatformOperatorCapability): MiddlewareHandler<AppBindings> {
    const authorize = requireOperator(capability);
    return async (c, next) => {
      c.header("Cache-Control", "no-store");
      await authorize(c, async () => {
        if (c.var.platformOperator.kind !== "human") {
          throw new HttpError(403, "ops-human-required", "需要真人运营身份");
        }
        await next();
      });
    };
  }
  async function withDb<T>(run: (db: OpsControlDb) => Promise<T>): Promise<T> {
    try {
      return await run(await getDb());
    } catch {
      // 数据库错误文本可能包含受限凭证引用或案件元数据。
      throw new HttpError(503, "ops-legal-billing-unavailable", "运营数据暂不可用，请刷新后重试");
    }
  }

  return new Hono<AppBindings>()
    .get("/api/ops/privacy-requests", requireHuman("privacy.manage"), async (c) => {
      const offset = parse(offsetParam, c.req.query("offset"), "分页位置无效");
      const includeResponded = c.req.query("includeResponded") === "true";
      return c.json(await withDb((db) => listPrivacyRequests(db, offset, includeResponded)));
    })
    .post("/api/ops/privacy-requests", requireHuman("privacy.manage"), async (c) => {
      const input = parse(privacyRegistration, await c.req.json().catch(() => null), "请核对请求类型、接收时间和原案 ID");
      const result = await withDb((db) => registerPrivacyRequest(db, input, c.var.platformOperator.subject));
      if (result === "invalid_date") throw new HttpError(400, "privacy-received-at-invalid", "接收时间不能晚于当前时间");
      if (result === "original_invalid") {
        throw new HttpError(409, "privacy-original-invalid", "原案须已答复并拒绝，申诉须在原案答复后收到");
      }
      if (result === "case_conflict") throw new HttpError(409, "privacy-case-conflict", "案件 ID 已用于不同的请求");
      return c.json({ item: result }, 201);
    })
    .post("/api/ops/privacy-requests/respond", requireHuman("privacy.manage"), async (c) => {
      const input = parse(privacyResponse, await c.req.json().catch(() => null), "请核对案件 ID、答复时间、决定和摘要引用");
      const result = await withDb((db) => recordPrivacyResponse(db, input, c.var.platformOperator.subject));
      if (result === "not_found") throw new HttpError(404, "privacy-request-not-found", "找不到隐私请求");
      if (result === "invalid_date") throw new HttpError(400, "privacy-responded-at-invalid", "答复时间须在接收时间和当前时间之间");
      if (result === "intake_only") throw new HttpError(409, "exit-intake-only", "当前仅受理申请，不能标为已履行");
      if (result === "already_responded") throw new HttpError(409, "privacy-already-responded", "案件已答复，请刷新查看");
      return c.json({ item: result });
    })
    .get("/api/ops/hosted-retention/workspaces", requireHuman("retention.manage"), async (c) => {
      const query = (c.req.query("q") ?? "").trim().slice(0, 256);
      return c.json({ items: await withDb((db) => findHostedWorkspaces(db, query)) });
    })
    .get("/api/ops/hosted-retention/dry-run", requireHuman("retention.manage"), async (c) =>
      c.json(await withDb(previewHostedRetention)))
    .post("/api/ops/hosted-retention/workspaces", requireHuman("retention.manage"), async (c) => {
      const input = parse(hostedChange, await c.req.json().catch(() => null), "请核对工作区、结束时间和导出交接凭证引用");
      const result = await withDb((db) => changeHostedRetention(db, input, c.var.platformOperator.subject));
      if (result === "not_found") throw new HttpError(404, "hosted-workspace-not-found", "找不到工作区");
      if (result === "unavailable") throw new HttpError(409, "hosted-workspace-unavailable", "当前工作区状态不允许此留存操作");
      if (result === "stale") throw new HttpError(409, "hosted-workspace-stale", "工作区状态已变化，请重新查询后确认");
      if (result === "invalid_date") throw new HttpError(400, "hosted-ended-at-invalid", "结束时间不能晚于当前时间");
      return c.json({ item: result });
    })
    .get("/api/ops/paddle/pending-claims", requireHuman("billing.paddle.claim"), async (c) => {
      const environment = requirePaddleHostedEnvironment();
      const offset = parse(offsetParam, c.req.query("offset"), "分页位置无效");
      return c.json(await withDb((db) => listPendingPaddleClaims(db, environment, offset)));
    })
    .get("/api/ops/paddle/claim-targets", requireHuman("billing.paddle.claim"), async (c) => {
      requirePaddleHostedEnvironment();
      const kind = parse(z.enum(["workspace", "billing_account"]), c.req.query("kind"), "请选择工作区或计费账户");
      const query = (c.req.query("q") ?? "").trim().slice(0, 256);
      return c.json({ items: await withDb((db) => findPaddleClaimTargets(db, kind, query)) });
    })
    .post("/api/ops/paddle/claims", requireHuman("billing.paddle.claim"), async (c) => {
      const environment = requirePaddleHostedEnvironment();
      const input = parse(paddleClaim, await c.req.json().catch(() => null), "请核对订阅、客户、工作区和计费账户");
      const result = await withDb((db) => claimPaddlePurchase(db, environment, {
        subscriptionId: input.subscriptionId, customerId: input.customerId,
        workspace: input.workspaceId, billingAccount: input.billingAccountId, actorSubject: c.var.platformOperator.subject,
      }));
      if (result === "subscription_unavailable") throw new HttpError(409, "paddle-subscription-unavailable",
        environment === "sandbox" ? "订阅尚无可认领的沙箱账单快照" : "订阅尚无可认领的正式账单快照");
      if (result === "customer_mismatch") throw new HttpError(409, "paddle-customer-mismatch", "客户 ID 与 Paddle 最新账单快照不符");
      if (result === "already_bound") throw new HttpError(409, "paddle-already-bound", "订阅已绑定其他目标");
      if (result === "target_unavailable") throw new HttpError(409, "paddle-target-unavailable", "工作区或计费账户当前不可用");
      return c.json({ result });
    });
}
