import { RecordId, StringRecordId } from "surrealdb";
import { getRootDatabaseSession, withRootDatabaseSessions } from "../db/root-connection";
import { ProductEntitlementService } from "../product-entitlement/service";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { AiAllowancePlanCycleSynchronizer } from "../ai-allowance/plan-cycle";
import { getContentProjectionSession } from "../content/reader-session";
import { fetchContentReaderCatalogTargets, writeContentReaderProjection, type ContentReaderCatalog } from "../content/reader-projection";
import { planContentReaderExchange, type ContentReaderEntitlement } from "../content/reader-exchange";
import { env } from "../env";
import { toIsoDateTimeString } from "../db/surreal-values";
import type { ContentProjectionClient } from "../content/reader-session";
import type { ExplicitResourceSource } from "./provisioning-saga";
import type { ProvisioningBudget } from "./provisioning-budget";
import type { ProvisioningSystemWrite } from "./create-workspace";
import { runTrialDeliveryStage, trialStageQuery, type TrialDeliveryStage } from "./pro-trial-delivery-stage";

type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => Array.isArray(v) && Array.isArray(v[0]) ? v[0] as Row[] : [];

export function planTrialContentCatalog(
  catalog: ContentReaderCatalog,
  input: Omit<Parameters<typeof planContentReaderExchange>[0], "body" | "content" | "entitlement"> & {
    entitlement: ContentReaderEntitlement;
  },
) {
  const matched = new Set<string>();
  const plans = [];
  for (const { publicId, target } of catalog.targets) {
    const planned = planContentReaderExchange({ ...input, body: { contentPublicId: publicId }, content: target });
    if (planned.ok && ["search", "read", "cite"].every(a => planned.plan.write.gateActions.includes(a))
      && planned.plan.write.gateAiActions.includes("research")) {
      plans.push(planned.plan);
      for (const key of target.collectionKeys) matched.add(key);
    }
  }
  const published = new Set(catalog.publishedCollectionKeys);
  const emptyCollectionKeys = input.entitlement.collections.filter(key => !published.has(key));
  const licenseReady = catalog.publishedCollectionKeys.every(key => matched.has(key));
  return { plans, emptyCollectionKeys, licenseReady };
}

/** activate 前的控制面交付。仅声明来源的 creator 可调用；无业务正文读取、无用户 token。 */
export function createProTrialDelivery(deps: {
  session?: (database: string, namespace?: string) => Promise<{ query(sql: string, vars?: Record<string, unknown>): Promise<unknown> }>;
  content?: () => Promise<ContentProjectionClient>;
  stageTimeoutMs?: Partial<Record<TrialDeliveryStage, number>>;
} = {}) {
  const session = deps.session ?? getRootDatabaseSession;
  const getContent = deps.content ?? getContentProjectionSession;
  return async (input: { workspaceId: string; dbName: string; subject: string; trial: NonNullable<ExplicitResourceSource["trial"]>; budget?: ProvisioningBudget; assertOwned?: () => Promise<void>; writeSystem?: ProvisioningSystemWrite; writeWorkspace?: ProvisioningSystemWrite; writeContent?: ProvisioningSystemWrite }) => {
    const { trial } = input;
    const context = { claim: trial.claimId, dbName: input.dbName };
    const stage = <T>(name: TrialDeliveryStage, run: (signal: AbortSignal) => Promise<T>) =>
      runTrialDeliveryStage(context, name, async signal => {
        await input.assertOwned?.();
        signal.throwIfAborted();
        return run(signal);
      }, deps.stageTimeoutMs?.[name], input.budget);
    const trialStore = (signal: AbortSignal, getSession: typeof session = session) =>
      new SurrealProductEntitlementStore(async (database, namespace) => {
        signal.throwIfAborted();
        return trialStageQuery(await getSession(database, namespace), signal, false, input.budget);
      }, env.SURREAL_NS, false, input.writeSystem);

    const planCycle = await stage("refresh-subscription-driven", async signal => {
      if (Date.parse(trial.endsAt) <= Date.now()) throw new Error("trial-expired");
      const refresh = async (getSession: (database: string, namespace: string) => ReturnType<typeof session>) => {
        signal.throwIfAborted();
        const db = await getSession("_system", env.SURREAL_NS);
        const store = trialStore(signal, async () => db);
        const products = new ProductEntitlementService(store);
        return await products.refreshSubscriptionDriven(input.workspaceId, { correlationId: trial.claimId });
      };
      const result = deps.session ? await refresh(deps.session) : await withRootDatabaseSessions(refresh);
      if (!result.planCycle || result.planCycle.baseSourceKind !== "trial" || result.planCycle.expiresAt !== trial.endsAt) throw new Error("trial-product-not-ready");
      return result.planCycle;
    });
    // 权益刷新完成后，工作区额度写入和内容目录只读检查互不依赖。
    // 等两路都结束再处理失败，避免释放租约后仍有写入。投影仍须等额度回读通过。
    const syncAllowance = async () => {
      const db = await stage("workspace-session", () => session(input.dbName));
      const workspaceQuery = (signal: AbortSignal, retry = false) => {
        const scoped = trialStageQuery(db, signal, false, input.budget);
        const write = input.writeWorkspace;
        return trialStageQuery(write ? { query: (sql, params) => write(scoped, sql, params ?? {}) } : scoped,
          signal, retry, input.budget);
      };
      await stage("ai-rate-card", async signal => {
        const workspace = workspaceQuery(signal, true);
        await workspace.query(`INSERT INTO ai_rate_card {
          id: $id, action_key: "research", revision: $revision, amount: $amount,
          revision_label: $label, tier_label: "Pro 试用研究", status: "active"
        } ON DUPLICATE KEY UPDATE status = status;`, {
          id: new RecordId("ai_rate_card", `pro_trial_${trial.rateRevision}`), revision: trial.rateRevision,
          amount: trial.researchRate, label: trial.fixture ? "approved-trial-fixture" : "approved-pro-trial",
        });
        const rate = rows(await workspace.query('SELECT amount, revision FROM ai_rate_card WHERE action_key = "research" AND status = "active" ORDER BY revision DESC LIMIT 1;'))[0];
        if (rate?.amount !== trial.researchRate || rate.revision !== trial.rateRevision) throw new Error("trial-rate-readback-failed");
      });
      await stage("allowance-sync", async signal => {
        const workspace = workspaceQuery(signal, input.writeWorkspace !== undefined);
        await new AiAllowancePlanCycleSynchronizer({ workspaceSession: async () => workspace }).sync(planCycle, trial.claimId);
        const bucket = rows(await workspace.query("SELECT total, expires_at FROM ai_allowance_bucket WHERE period_key = $period AND upgrade_event_key = NONE;", { period: planCycle.periodKey }))[0];
        if (!bucket || bucket.total !== planCycle.cycleAllowance) throw new Error("trial-allowance-readback-failed");
      });
    };
    const prepareContent = async () => {
      const snapshot = await stage("current-snapshot", async signal => {
        const result = await trialStore(signal).contentSnapshot(input.workspaceId);
        if (!result || result.productPlanRevisionId !== trial.productRevisionId) throw new Error("trial-snapshot-mismatch");
        return result;
      });
      const content = await stage("content-session", getContent);
      const plans = await stage("content-catalog-targets", async signal => {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const collections = snapshot.collections.map(c => c.key);
        const catalog = await fetchContentReaderCatalogTargets(trialStageQuery(content, signal), collections);
        const plan = planTrialContentCatalog(catalog, { subject: input.subject,
          workspaceDb: input.dbName, workspaceActive: true, membership: "active", activeSubjects: [input.subject],
          nowSeconds, subjectExpiresAtSeconds: nowSeconds + 900, subjectIsContentReader: false,
          database: env.CONTENT_DATABASE, namespace: env.SURREAL_NS,
          entitlement: { revision: snapshot.revision, generation: snapshot.generation, digest: snapshot.digest, resolverVersion: snapshot.resolverVersion,
            effectiveUntilSeconds: Math.floor(Date.parse(trial.endsAt) / 1000), collections,
            contentActions: snapshot.actions, aiActions: snapshot.aiActions },
        });
        if (plan.emptyCollectionKeys.length) {
          console.info("[pro-trial] empty content collections", { ...context, collectionKeys: plan.emptyCollectionKeys });
        }
        if (!plan.licenseReady) throw new Error("trial-content-license-not-ready");
        return plan.plans;
      });
      return { snapshot, content, plans };
    };
    const [allowance, prepared] = await Promise.allSettled([syncAllowance(), prepareContent()]);
    if (allowance.status === "rejected") throw allowance.reason;
    if (prepared.status === "rejected") throw prepared.reason;
    const { snapshot, content, plans } = prepared.value;
    if (plans.length > 0) await stage("content-projection", async signal => {
      const projection = trialStageQuery(content, signal, false, input.budget);
      for (const plan of plans) {
        const write = input.writeContent;
        await writeContentReaderProjection(write ? {
          query(sql, params) {
            signal.throwIfAborted();
            return write(projection, sql, params ?? {});
          },
        } : projection, plan.write);
      }
      const state = rows(await projection.query("SELECT digest, status FROM $id;", { id: new RecordId("content_authorization_projection", [input.dbName]) }))[0];
      if (state?.digest !== snapshot.digest || state.status !== "active") throw new Error("trial-content-readback-failed");
    });
    const systemDb = await stage("system-session", () => session("_system"));
    await stage("system-validation", async signal => {
      const system = trialStageQuery(systemDb, signal);
      const claim = rows(await system.query("SELECT lease, lease_until, ends_at FROM $id;", { id: new StringRecordId(trial.claimId) }))[0];
      const leaseUntil = toIsoDateTimeString(claim?.lease_until);
      if (claim?.lease !== trial.leaseId || !leaseUntil || Date.parse(leaseUntil) <= Date.now()) throw new Error("trial-provisioning-fence-lost");
      const rights = rows(await system.query(`SELECT id FROM billing_account_member WHERE billing_account = $account AND subject = $subject AND status = "active" AND role INSIDE ["owner", "admin"]
        AND billing_account.status = "active" AND billing_account IN (SELECT VALUE billing_account FROM pro_trial_eligibility WHERE enabled = true);`, { account: new StringRecordId(trial.billingAccountId), subject: input.subject }));
      if (!rights.length) throw new Error("trial-billing-authority-revoked");
      if (Date.parse(trial.endsAt) <= Date.now()) throw new Error("trial-expired");
    });
  };
}

export const deliverProTrial = createProTrialDelivery();
