import { DateTime, NotFoundError, StringRecordId } from "surrealdb";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession, withRootDatabaseSessions } from "../db/root-connection";
import { toIsoDateTimeString, toStringRecordId, toSurrealNone } from "../db/surreal-values";
import { env } from "../env";
import type { ContentGrantFact, FeatureValue, NamedCollection, ProductRevisionBody, ResourceFact, SubscriptionFact } from "./resolve";
import { ProductEntitlementError, ProductPublicationRace, type AuditRecord, type GrantFactRow, type PointWorkspaceOptions, type ProductEntitlementStore, type SnapshotRecord, type WorkspaceRef, type WorkspaceRuntimeRef } from "./service";

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  beginTransaction?(): Promise<PublicationTransaction>;
};
type PublicationTransaction = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  commit(): Promise<void>;
  cancel(): Promise<void>;
};
type SessionFactory = (database: string, namespace: string) => Promise<Queryable>;
type Row = Record<string, unknown>;

const CONTENT_AUTHORITY_SQL = `
  LET $authorityId = type::record("content_entitlement_authority", [$current.db_name]);
  LET $authority = (SELECT * FROM ONLY $authorityId);
  LET $target = IF $movePointer THEN $next ELSE $linked END;
  LET $projectionMismatch = array::len(SELECT VALUE id FROM content_authorization_projection
    WHERE workspace_id = $current.db_name AND status = "active"
      AND (revision_number != $target.revision OR digest != $target.digest)) > 0;
  LET $rotate = $current.db_name != NONE AND ($movePointer OR $authority = NONE
    OR $authority.revision != $target.revision OR $authority.digest != $target.digest OR $projectionMismatch);
  LET $generation = IF $rotate THEN rand::uuid() ELSE $authority.generation END;
  LET $removeAll = IF $rotate THEN (
    $movePointer OR $authority != NONE OR $target.revision = NONE
    OR array::len($target.content_collections ?? []) = 0
    OR array::len(($target.content_actions ?? []) + ($target.ai_actions ?? [])) = 0
    OR $projectionMismatch
  ) ELSE false END;
  LET $projections = IF $removeAll THEN (
    SELECT VALUE id FROM content_authorization_projection WHERE workspace_id = $current.db_name AND status = "active"
  ) ELSE [] END;
  LET $gates = IF $rotate THEN (
    SELECT VALUE id FROM content_read_gate WHERE workspace_id = $current.db_name AND status = "active"
      AND ($removeAll OR revision != <string>$target.revision)
  ) ELSE [] END;
  IF $rotate {
    IF array::len($projections) > 0 { UPDATE $projections SET status = "closed" RETURN NONE; };
    IF array::len($gates) > 0 { UPDATE $gates SET status = "closed" RETURN NONE; };
    UPSERT $authorityId CONTENT {
      generation: $generation, revision: $target.revision, digest: $target.digest, write_nonce: rand::uuid()
    } RETURN NONE;
  };
  USE DB _system;
  IF $movePointer {
    UPDATE $workspace SET current_product_entitlement = $snapshot RETURN NONE;
  };
  IF $rotate AND (array::len($projections) + array::len($gates) > 0 OR ($movePointer
    AND array::len($linked.content_collections ?? []) > 0
    AND array::len(($linked.content_actions ?? []) + ($linked.ai_actions ?? [])) > 0)) {
    INSERT INTO product_entitlement_audit {
      actor_subject: "system:content-entitlement", action: "content_revoke", workspace: $workspace,
      reason: IF $movePointer THEN ($causationId ?? $target.correlation_id) ELSE "reconcile" END,
      idempotency_key: <string>$generation, request_digest: $target.digest ?? "none",
      entitlement: $target.id, product_plan_revision: $target.product_plan_revision
    };
  };
`;

const CONTENT_SNAPSHOT_FIELDS = "id, revision, digest, correlation_id, product_plan_revision, content_collections, content_actions, ai_actions";

const rows = (value: unknown): Row[] => Array.isArray(value) && Array.isArray(value[0]) ? value[0] as Row[] : [];
const first = (value: unknown): Row | null => rows(value)[0] ?? null;
const idOf = (value: unknown): string | null => toStringRecordId(value)?.toString() ?? (typeof value === "string" ? value : null);
const when = (value: unknown): string | null => toIsoDateTimeString(value);
const asNumber = (value: unknown): number | null => typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;
const recordParam = (value: unknown): StringRecordId => {
  const id = idOf(value);
  if (!id) throw new Error("missing record id");
  return new StringRecordId(id);
};

function collectionsOf(value: unknown): NamedCollection[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Row;
    const key = typeof row.collection_key === "string" ? row.collection_key : null;
    const label = typeof row.display_name === "string" ? row.display_name : null;
    return key && label ? [{ key, label }] : [];
  });
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function featuresOf(value: unknown): FeatureValue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Row;
    if (typeof row.feature_key !== "string" || typeof row.enabled !== "boolean") return [];
    return [{ key: row.feature_key, enabled: row.enabled, limit: asNumber(row.limit_value) }];
  });
}

function isConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already|duplicate|unique/iu.test(message);
}

export class SurrealProductEntitlementStore implements ProductEntitlementStore {
  constructor(
    private readonly getSession?: SessionFactory,
    private readonly namespace = env.SURREAL_NS,
    private readonly callerOwnsTransaction = false,
    private readonly fencedWrite?: (db: Queryable, sql: string, params: Record<string, unknown>) => Promise<unknown>,
    private readonly contentDatabase = env.CONTENT_DATABASE,
  ) {}

  private async db(): Promise<Queryable> {
    return await (this.getSession ?? getRootDatabaseSession)("_system", this.namespace);
  }

  async withPublicationTransaction<T>(run: (store: ProductEntitlementStore) => Promise<T>): Promise<T> {
    if (this.callerOwnsTransaction || this.fencedWrite) {
      throw new Error("Publication requires its own database transaction");
    }
    const attempt = async (db: Queryable): Promise<T> => {
      if (!db.beginTransaction) throw new Error("Database transaction support is required for publication");
      const tx = await db.beginTransaction();
      const transactionalStore = new SurrealProductEntitlementStore(async (database, namespace) => {
        if (database !== "_system" || namespace !== this.namespace) throw new Error("Invalid publication transaction scope");
        return tx;
      }, this.namespace, true);
      try {
        const result = await run(transactionalStore);
        await tx.commit();
        return result;
      } catch (cause) {
        const canceled = await tx.cancel().then(() => true, () => false);
        // INSERT IGNORE 返回零行代表唯一登记未取得；只有确认取消成功，才允许新事务核验。
        // 未知 COMMIT 响应绝不借此重放；结构化、明确已回滚的冲突由通用 helper 处理。
        if (cause instanceof ProductPublicationRace && !canceled) {
          throw new Error("Publication rollback could not be confirmed", { cause });
        }
        throw cause;
      }
    };
    try {
      return await retryAtomicConflict(
        () => this.getSession ? this.db().then(attempt)
          : withRootDatabaseSessions(get => get("_system", this.namespace).then(attempt)),
        error => error instanceof ProductPublicationRace,
        6,
      );
    } catch (cause) {
      if (cause instanceof ProductPublicationRace || isAtomicConflict(cause)) {
        throw new ProductEntitlementError("conflict", "产品版本发生并发冲突，请重查后重试");
      }
      throw cause;
    }
  }

  private async atomicWrite(sql: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.fencedWrite) return this.fencedWrite(await this.db(), sql, params);
    if (this.getSession) {
      const db = await this.db();
      if (this.callerOwnsTransaction) return db.query(sql, params);
      return retryAtomicConflict(() => db.query(sql, params));
    }
    // 每次重试都用不受共享池淘汰影响的会话；会话不存在时 RPC 尚未执行事务。
    return retryAtomicConflict(
      () => withRootDatabaseSessions(async (openSession) => {
        const db = await openSession("_system", this.namespace);
        return await db.query(sql, params);
      }),
      (error) => error instanceof NotFoundError && error.details?.kind === "Session",
    );
  }

  async workspaceBySlug(slug: string): Promise<WorkspaceRef | null> {
    const row = first(await (await this.db()).query(`SELECT id, slug FROM workspace WHERE slug = $slug LIMIT 1;`, { slug }));
    const id = idOf(row?.id);
    return row && id && typeof row.slug === "string" ? { id, slug: row.slug } : null;
  }

  async workspaceById(id: string): Promise<WorkspaceRuntimeRef | null> {
    const row = first(await (await this.db()).query(`SELECT id, slug, db_name FROM $id;`, { id: new StringRecordId(id) }));
    const rowId = idOf(row?.id);
    if (!row || !rowId || typeof row.slug !== "string" || typeof row.db_name !== "string") return null;
    return { id: rowId, slug: row.slug, dbName: row.db_name };
  }

  async membership(subject: string, workspaceId: string): Promise<"admin" | "participant" | null> {
    const row = first(await (await this.db()).query(`SELECT role FROM user_workspace_index
      WHERE subject = $subject AND workspace = $workspace AND disabled_at = NONE LIMIT 1;`, {
      subject, workspace: new StringRecordId(workspaceId),
    }));
    return row?.role === "admin" || row?.role === "participant" ? row.role : null;
  }

  async displayNames(planKey: string | null, collectionKeys: string[]) {
    const collectionNamesEn = new Map<string, string>();
    if (!planKey && collectionKeys.length === 0) return { collectionNamesEn };
    const db = await this.db();
    const [plan, collections] = await Promise.all([
      planKey ? db.query("SELECT display_name_en FROM product_plan WHERE plan_key = $planKey LIMIT 1;", { planKey }) : null,
      collectionKeys.length ? db.query("SELECT collection_key, display_name_en FROM content_collection WHERE collection_key INSIDE $collectionKeys;", { collectionKeys }) : null,
    ]);
    for (const row of rows(collections)) {
      if (typeof row.collection_key === "string" && typeof row.display_name_en === "string") {
        collectionNamesEn.set(row.collection_key, row.display_name_en);
      }
    }
    const planNameEn = first(plan)?.display_name_en;
    return { collectionNamesEn, ...(typeof planNameEn === "string" ? { planNameEn } : {}) };
  }

  async activeItem(workspaceId: string): Promise<SubscriptionFact | null> {
    const db = await this.db();
    const item = first(await db.query(`SELECT * FROM quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;`, {
      workspace: new StringRecordId(workspaceId),
    }));
    if (!item) return null;
    const itemId = idOf(item.id);
    const subscriptionId = idOf(item.subscription);
    const effectiveFrom = when(item.effective_from);
    if (!itemId || !subscriptionId || !effectiveFrom || typeof item.status !== "string") return null;
    const subscription = first(await db.query(`SELECT * FROM $id;`, { id: new StringRecordId(subscriptionId) }));
    const accountId = idOf(subscription?.billing_account);
    const account = accountId ? first(await db.query(`SELECT account_key FROM $id;`, { id: new StringRecordId(accountId) })) : null;
    if (!subscription || typeof account?.account_key !== "string" || typeof subscription.status !== "string") return null;
    const oldSourceId = idOf(item.converted_trial_source);
    const convertedAt = when(item.converted_trial_at);
    const oldSource = oldSourceId ? first(await db.query("SELECT billing_account FROM $id;", { id: new StringRecordId(oldSourceId) })) : null;
    let trialConversion = oldSourceId && convertedAt && typeof item.converted_trial_event === "string"
      && idOf(oldSource?.billing_account) === accountId
      ? { sourceId: oldSourceId, at: convertedAt, eventKey: item.converted_trial_event } : undefined;
    // 转换身份优先取事件写入的显式戳；戳缺失时按合法商业状态派生——
    // 同一 workspace + 同一 billing account 下，当前付费来源之前最近一条
    // 被商业指派结束的 trialing item 即被替换的旧试用来源（LCA14 D3）。
    if (!trialConversion && accountId) {
      const ended = first(await db.query(
        `SELECT subscription, effective_until, causation_id FROM quota_subscription_item
         WHERE workspace = $workspace AND status = "ended"
           AND subscription.status = "trialing"
           AND subscription.billing_account = $account
           AND ended_reason INSIDE ["manual_assignment", "contract_assignment", "payer_switch"]
         ORDER BY effective_until DESC LIMIT 1;`,
        {
          workspace: new StringRecordId(workspaceId),
          account: new StringRecordId(accountId),
        },
      ));
      const derivedSourceId = idOf(ended?.subscription);
      const derivedAt = when(ended?.effective_until);
      const derivedEvent = typeof ended?.causation_id === "string" && ended.causation_id.length > 0
        ? ended.causation_id
        : null;
      if (derivedSourceId && derivedAt && derivedEvent) {
        trialConversion = { sourceId: derivedSourceId, at: derivedAt, eventKey: derivedEvent };
      }
    }
    const hostedChangeAt = when(item.paddle_entitlement_changed_at);
    return {
      itemId,
      status: item.status as SubscriptionFact["status"],
      effectiveFrom,
      effectiveUntil: when(item.effective_until),
      productPlanRevisionId: idOf(item.product_plan_revision),
      subscriptionId,
      billingAccountKey: account.account_key,
      subscriptionStatus: subscription.status as SubscriptionFact["subscriptionStatus"],
      seatQuantity: typeof item.seat_quantity === "number" ? item.seat_quantity : undefined,
      hostedChange: hostedChangeAt && typeof item.paddle_entitlement_change_event === "string"
        ? { key: item.paddle_entitlement_change_event, effectiveAt: hostedChangeAt } : undefined,
      trialConversion,
      // 周期身份取订阅自身的付费窗口，缺省回退 paid_through / item 窗口：
      // 周期内升级（换 item）不改变周期身份，续期（推进订阅周期）才换。
      cycleFrom: when(subscription.current_period_start) ?? effectiveFrom,
      cycleUntil: when(subscription.current_period_end)
        ?? when(subscription.paid_through)
        ?? when(item.effective_until),
    };
  }

  async bindProductRevision(itemId: string, productPlanRevisionId: string): Promise<boolean> {
    const updated = await this.atomicWrite(`UPDATE $item SET product_plan_revision = $revision, revision += 1
      WHERE status = "active" AND active_workspace != NONE RETURN AFTER;`, {
      item: new StringRecordId(itemId), revision: new StringRecordId(productPlanRevisionId),
    });
    return first(updated) !== null;
  }

  async productRevision(id: string): Promise<ProductRevisionBody | null> {
    const db = await this.db();
    const row = first(await db.query(`SELECT * FROM $id;`, { id: new StringRecordId(id) }));
    if (!row) return null;
    const plan = first(await db.query(`SELECT plan_key, display_name FROM $id;`, { id: recordParam(row.plan) }));
    const content = first(await db.query(`SELECT collections, actions FROM $id;`, { id: recordParam(row.content_template) }));
    const ai = first(await db.query(`SELECT actions FROM $id;`, { id: recordParam(row.ai_template) }));
    const features = first(await db.query(`SELECT features FROM $id;`, { id: recordParam(row.feature_template) }));
    const revision = asNumber(row.revision);
    if (!plan || typeof plan.plan_key !== "string" || typeof plan.display_name !== "string" || revision === null) return null;
    return {
      id, planKey: plan.plan_key, planName: plan.display_name, revision,
      collections: collectionsOf(content?.collections), actions: stringsOf(content?.actions),
      aiActions: stringsOf(ai?.actions), features: featuresOf(features?.features),
    };
  }

  async resourceTemplateExists(id: string): Promise<boolean> {
    const row = first(await (await this.db()).query(`SELECT id FROM $id;`, { id: new StringRecordId(id) }));
    return Boolean(row);
  }

  async upsertCollection(key: string, label: string): Promise<{ id: string; key: string; label: string }> {
    const row = first(await (await this.db()).query(`INSERT INTO content_collection {
      collection_key: $key, display_name: $label, status: "active"
    } ON DUPLICATE KEY UPDATE display_name = $label RETURN AFTER;`, { key, label }));
    const id = idOf(row?.id);
    if (!id) throw new Error("content collection was not saved");
    return { id, key, label };
  }

  async insertContentTemplate(actor: string, collections: { id: string; key: string; label: string }[], actions: string[]): Promise<string> {
    const row = first(await (await this.db()).query(`CREATE content_template_revision CONTENT {
      collections: $collections, actions: $actions, created_by_subject: $actor
    };`, {
      actor, actions,
      collections: collections.map((item) => ({
        collection: new StringRecordId(item.id), collection_key: item.key, display_name: item.label,
      })),
    }));
    const id = idOf(row?.id);
    if (!id) throw new Error("content template was not saved");
    return id;
  }

  async insertAiTemplate(actor: string, actions: string[]): Promise<string> {
    const row = first(await (await this.db()).query(`CREATE ai_template_revision CONTENT {
      actions: $actions, created_by_subject: $actor
    };`, { actor, actions }));
    const id = idOf(row?.id);
    if (!id) throw new Error("ai template was not saved");
    return id;
  }

  async insertFeatureTemplate(actor: string, features: FeatureValue[]): Promise<string> {
    const row = first(await (await this.db()).query(`CREATE feature_template_revision CONTENT {
      features: $features, created_by_subject: $actor
    };`, {
      actor,
      features: features.map((feature) => ({ feature_key: feature.key, enabled: feature.enabled, limit_value: toSurrealNone(feature.limit) })),
    }));
    const id = idOf(row?.id);
    if (!id) throw new Error("feature template was not saved");
    return id;
  }

  async upsertPlan(planKey: string, displayName: string): Promise<string> {
    const row = first(await (await this.db()).query(`INSERT INTO product_plan {
      plan_key: $planKey, display_name: $displayName, status: "active"
    } ON DUPLICATE KEY UPDATE display_name = $displayName RETURN AFTER;`, { planKey, displayName }));
    const id = idOf(row?.id);
    if (!id) throw new Error("product plan was not saved");
    return id;
  }

  async insertProductRevision(input: {
    planId: string; revision: number; resourceTemplateId: string; contentTemplateId: string;
    aiTemplateId: string; featureTemplateId: string; actor: string; correlationId: string;
  }): Promise<string | null> {
    try {
      const row = first(await (await this.db()).query(`INSERT IGNORE INTO product_plan_revision {
        plan: $plan, revision: $revision, resource_template: $resource, content_template: $content,
        ai_template: $ai, feature_template: $feature, created_by_subject: $actor, correlation_id: $correlationId
      };`, {
        plan: new StringRecordId(input.planId), revision: input.revision,
        resource: new StringRecordId(input.resourceTemplateId), content: new StringRecordId(input.contentTemplateId),
        ai: new StringRecordId(input.aiTemplateId), feature: new StringRecordId(input.featureTemplateId),
        actor: input.actor, correlationId: input.correlationId,
      }));
      return idOf(row?.id);
    } catch (error) {
      if (!this.callerOwnsTransaction && isConflict(error)) return null;
      throw error;
    }
  }

  async productRevisionId(planId: string, revision: number): Promise<string | null> {
    const row = first(await (await this.db()).query(`SELECT id FROM product_plan_revision WHERE plan = $plan AND revision = $revision LIMIT 1;`, {
      plan: new StringRecordId(planId), revision,
    }));
    return idOf(row?.id);
  }

  async setActiveRevision(planId: string, revisionId: string): Promise<void> {
    await (await this.db()).query(`
      LET $head = (SELECT active_revision FROM ONLY $plan);
      LET $linked = IF $head = NONE THEN NONE ELSE $head.active_revision END;
      LET $next = (SELECT revision FROM ONLY $revision);
      IF $next.revision != NONE AND ($linked = NONE OR $linked.revision < $next.revision) {
        UPDATE $plan SET active_revision = $revision;
      };
    `, {
      plan: new StringRecordId(planId), revision: new StringRecordId(revisionId),
    });
  }

  async grants(workspaceId: string): Promise<ContentGrantFact[]> {
    return rows(await (await this.db()).query(`SELECT * FROM content_grant WHERE workspace = $workspace
      AND id NOT IN (SELECT VALUE grant FROM content_grant_revocation WHERE workspace = $workspace)
      ORDER BY id;`, {
      workspace: new StringRecordId(workspaceId),
    })).flatMap((row) => {
      const id = idOf(row.id);
      const effectiveFrom = when(row.effective_from);
      if (!id || !effectiveFrom || typeof row.label !== "string") return [];
      return [{
        id, label: row.label, collections: collectionsOf(row.collections), actions: stringsOf(row.actions),
        effectiveFrom, effectiveUntil: when(row.effective_until),
      }];
    });
  }

  /** LCA13：含已撤销标记的完整赠送事实（运营解释视图与历史列表用）。 */
  async grantFacts(workspaceId: string): Promise<GrantFactRow[]> {
    const db = await this.db();
    const revokedIds = new Set(rows(await db.query(
      `SELECT id, grant FROM content_grant_revocation WHERE workspace = $workspace;`,
      { workspace: new StringRecordId(workspaceId) },
    )).flatMap((row) => {
      const grantId = idOf(row.grant);
      return grantId ? [grantId] : [];
    }));
    return rows(await db.query(`SELECT * FROM content_grant WHERE workspace = $workspace ORDER BY id;`, {
      workspace: new StringRecordId(workspaceId),
    })).flatMap((row) => {
      const id = idOf(row.id);
      const effectiveFrom = when(row.effective_from);
      if (!id || !effectiveFrom || typeof row.label !== "string") return [];
      const idempotencyKey = typeof row.idempotency_key === "string" ? row.idempotency_key : null;
      return [{
        id, label: row.label, collections: collectionsOf(row.collections), actions: stringsOf(row.actions),
        effectiveFrom, effectiveUntil: when(row.effective_until),
        reason: typeof row.reason === "string" ? row.reason : null,
        operatorSubject: typeof row.created_by_subject === "string" ? row.created_by_subject : null,
        idempotencyKey,
        revoked: revokedIds.has(id),
      }];
    });
  }

  async grantById(workspaceId: string, grantId: string): Promise<GrantFactRow | null> {
    if (!grantId.startsWith("content_grant:")) return null;
    const row = first(await (await this.db()).query(`SELECT * FROM content_grant WHERE id = $id AND workspace = $workspace LIMIT 1;`, {
      id: new StringRecordId(grantId), workspace: new StringRecordId(workspaceId),
    }));
    if (!row) return null;
    const effectiveFrom = when(row.effective_from);
    if (!effectiveFrom || typeof row.label !== "string") return null;
    const revocation = first(await (await this.db()).query(
      `SELECT id, reason FROM content_grant_revocation WHERE grant = $grant LIMIT 1;`,
      { grant: new StringRecordId(grantId) },
    ));
    return {
      id: grantId, label: row.label, collections: collectionsOf(row.collections), actions: stringsOf(row.actions),
      effectiveFrom, effectiveUntil: when(row.effective_until),
      reason: typeof row.reason === "string" ? row.reason : null,
      operatorSubject: typeof row.created_by_subject === "string" ? row.created_by_subject : null,
      idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
      revoked: revocation !== null && revocation !== undefined,
      revokeReason: revocation && typeof revocation.reason === "string" ? revocation.reason : null,
    };
  }

  async insertGrantRevocation(workspaceId: string, grantId: string, reason: string, actor: string, idempotencyKey: string): Promise<"ok" | "replayed" | "conflict"> {
    try {
      await (await this.db()).query(`INSERT INTO content_grant_revocation {
        workspace: $workspace, grant: $grant, reason: $reason,
        created_by_subject: $actor, idempotency_key: $idempotencyKey
      };`, {
        workspace: new StringRecordId(workspaceId), grant: new StringRecordId(grantId),
        reason, actor, idempotencyKey,
      });
      return "ok";
    } catch (error) {
      if (!isConflict(error)) throw error;
      const existing = first(await (await this.db()).query(
        `SELECT id FROM content_grant_revocation WHERE workspace = $workspace AND idempotency_key = $key LIMIT 1;`,
        { workspace: new StringRecordId(workspaceId), key: idempotencyKey },
      ));
      if (existing) return "replayed";
      const sameGrant = first(await (await this.db()).query(
        `SELECT id FROM content_grant_revocation WHERE grant = $grant LIMIT 1;`,
        { grant: new StringRecordId(grantId) },
      ));
      // 同一 grant 已被别的幂等键撤销过：语义重复，按幂等成功返回。
      return sameGrant ? "replayed" : "conflict";
    }
  }

  /** LCA13：异常队列候选工作区（有活跃订阅项的），按 slug 稳定排序分页。 */
  async deliveryCandidates(limit: number, offset: number): Promise<WorkspaceRuntimeRef[]> {
    const rowsOut = rows(await (await this.db()).query(
      `SELECT id, slug, db_name FROM workspace
        WHERE id IN (SELECT VALUE active_workspace FROM quota_subscription_item WHERE status = "active")
        ORDER BY slug LIMIT $limit START $offset;`,
      { limit, offset },
    ));
    return rowsOut.flatMap((row) => {
      const id = idOf(row.id);
      if (!id || typeof row.slug !== "string" || typeof row.db_name !== "string") return [];
      return [{ id, slug: row.slug, dbName: row.db_name }];
    });
  }

  async insertGrant(workspaceId: string, grant: Omit<ContentGrantFact, "id" | "collections"> & {
    collections: { id: string; key: string; label: string }[];
    reason: string;
    actor: string;
    idempotencyKey: string;
  }): Promise<string | null> {
    try {
      const row = first(await (await this.db()).query(`INSERT INTO content_grant {
        workspace: $workspace, label: $label, collections: $collections, actions: $actions,
        effective_from: $effectiveFrom, effective_until: $effectiveUntil, reason: $reason,
        created_by_subject: $actor, idempotency_key: $idempotencyKey
      };`, {
        workspace: new StringRecordId(workspaceId), label: grant.label, actions: grant.actions,
        collections: grant.collections.map((item) => ({
          collection_key: item.key,
          display_name: item.label,
          collection: new StringRecordId(item.id),
        })),
        effectiveFrom: new DateTime(grant.effectiveFrom),
        effectiveUntil: toSurrealNone(grant.effectiveUntil ? new DateTime(grant.effectiveUntil) : null),
        reason: grant.reason, actor: grant.actor, idempotencyKey: grant.idempotencyKey,
      }));
      return idOf(row?.id);
    } catch (error) {
      if (!isConflict(error)) throw error;
      const existing = first(await (await this.db()).query(`SELECT id FROM content_grant WHERE workspace = $workspace AND idempotency_key = $key LIMIT 1;`, {
        workspace: new StringRecordId(workspaceId), key: grant.idempotencyKey,
      }));
      return idOf(existing?.id);
    }
  }

  async currentSnapshot(workspaceId: string): Promise<SnapshotRecord | null> {
    const pointer = first(await (await this.db()).query(`SELECT current_product_entitlement FROM $workspace;`, {
      workspace: new StringRecordId(workspaceId),
    }));
    const id = idOf(pointer?.current_product_entitlement);
    return id ? await this.snapshotById(id) : null;
  }

  async snapshotById(id: string): Promise<SnapshotRecord | null> {
    return await this.mapSnapshot(first(await (await this.db()).query(`SELECT * FROM $id;`, { id: new StringRecordId(id) })));
  }

  async maxSnapshotRevision(workspaceId: string): Promise<number | null> {
    const row = first(await (await this.db()).query(`SELECT revision FROM workspace_product_entitlement
      WHERE workspace = $workspace
      ORDER BY revision DESC LIMIT 1;`, {
      workspace: new StringRecordId(workspaceId),
    }));
    return asNumber(row?.revision);
  }

  async snapshotByDigest(workspaceId: string, digest: string): Promise<SnapshotRecord | null> {
    return await this.mapSnapshot(first(await (await this.db()).query(`SELECT * FROM workspace_product_entitlement
      WHERE workspace = $workspace AND digest = $digest LIMIT 1;`, {
      workspace: new StringRecordId(workspaceId), digest,
    })));
  }

  async insertSnapshot(row: SnapshotRecord): Promise<"ok" | "conflict"> {
    try {
      await this.atomicWrite(`INSERT INTO workspace_product_entitlement {
        workspace: $workspace, revision: $revision, digest: $digest, summary: $summary, resolver_version: $resolverVersion,
        base_source_kind: $baseSourceKind, base_source_id: $baseSourceId, product_plan_revision: $productPlanRevision,
        product_plan_key: $productPlanKey, product_plan_name: $productPlanName, product_revision_number: $productRevisionNumber,
        effective_from: $effectiveFrom, effective_until: $effectiveUntil, content_collections: $collections,
        content_actions: $actions, content_sources: $sources, ai_actions: $aiActions, features: $features,
        correlation_id: $correlationId
      };`, {
        workspace: new StringRecordId(row.workspaceId), revision: row.revision, digest: row.digest, summary: row.summary,
        resolverVersion: row.resolverVersion, baseSourceKind: row.baseSourceKind, baseSourceId: toSurrealNone(row.baseSourceId),
        productPlanRevision: toSurrealNone(row.productPlanRevisionId ? new StringRecordId(row.productPlanRevisionId) : null),
        productPlanKey: toSurrealNone(row.productPlanKey), productPlanName: toSurrealNone(row.productPlanName),
        productRevisionNumber: toSurrealNone(row.productRevisionNumber),
        effectiveFrom: toSurrealNone(row.effectiveFrom ? new DateTime(row.effectiveFrom) : null),
        effectiveUntil: toSurrealNone(row.effectiveUntil ? new DateTime(row.effectiveUntil) : null),
        collections: row.collections.map((item) => ({ collection_key: item.key, display_name: item.label })),
        actions: row.actions,
        sources: row.sources.map((source) => ({
          kind: source.kind, source_id: source.sourceId, label: source.label,
          effective_from: new DateTime(source.effectiveFrom),
          effective_until: toSurrealNone(source.effectiveUntil ? new DateTime(source.effectiveUntil) : null),
        })),
        aiActions: row.aiActions,
        features: row.features.map((feature) => ({ feature_key: feature.key, enabled: feature.enabled, limit_value: toSurrealNone(feature.limit) })),
        correlationId: row.correlationId,
      });
      return "ok";
    } catch (error) {
      if (isConflict(error)) return "conflict";
      throw error;
    }
  }

  async pointWorkspace(workspaceId: string, snapshotId: string, { causationId, audit }: PointWorkspaceOptions = {}): Promise<void> {
    // 指针必须跟随当前绑定产品，而不是单调最大的快照 revision：
    // digest 命中旧快照时，可以回指当前绑定产品；绑定失效后也可以回指无套餐快照。
    await this.atomicWrite(`
      ${this.callerOwnsTransaction ? "" : "BEGIN TRANSACTION;"}
      LET $next = (SELECT ${CONTENT_SNAPSHOT_FIELDS} FROM ONLY $snapshot WHERE workspace = $workspace);
      LET $current = (SELECT current_product_entitlement, db_name FROM ONLY $workspace WHERE status != "archived");
      LET $linked = (SELECT ${CONTENT_SNAPSHOT_FIELDS} FROM ONLY $current.current_product_entitlement);
      LET $item = (SELECT product_plan_revision, status, effective_from, effective_until,
        subscription.status AS subscription_status, product_plan_revision.plan.plan_key AS plan_key
        FROM quota_subscription_item WHERE active_workspace = $workspace LIMIT 1)[0];
      LET $bound = IF $item != NONE AND $item.status = "active"
        AND $item.effective_from <= time::now()
        AND ($item.effective_until = NONE OR $item.effective_until > time::now())
        AND ($item.subscription_status INSIDE ["active", "trialing"]
          OR ($item.subscription_status = "past_due" AND $item.plan_key INSIDE ["hosted_team", "hosted_business"]))
        THEN $item.product_plan_revision ELSE NONE END;
      LET $movePointer = $current != NONE AND $next.revision != NONE AND $next.id != $linked.id
         AND ($linked = NONE
           OR $linked.revision < $next.revision
           OR ($bound != NONE AND $next.product_plan_revision = $bound)
           OR ($bound = NONE AND $next.product_plan_revision = NONE AND $linked.product_plan_revision != NONE));
      USE DB ${this.contentDatabase};
      ${CONTENT_AUTHORITY_SQL}
      IF $movePointer AND $audit != NONE {
        INSERT INTO product_entitlement_audit {
          actor_subject: "system:product-entitlement", action: "repair", workspace: $workspace,
          reason: $audit.reason, idempotency_key: $audit.correlationId + ":" + <string>rand::uuid(),
          request_digest: crypto::sha256(<string>$workspace + ":" + <string>$snapshot + ":" + $audit.correlationId),
          entitlement: $snapshot, product_plan_revision: $next.product_plan_revision
        };
      };
      ${this.callerOwnsTransaction ? "" : "COMMIT TRANSACTION;"}
    `, {
      workspace: new StringRecordId(workspaceId), snapshot: new StringRecordId(snapshotId), causationId, audit,
    });
  }

  async reconcileContentEntitlement(workspaceId: string): Promise<{ snapshotId: string | null; generation: string } | null> {
    const result = await this.atomicWrite(`
      BEGIN TRANSACTION;
      LET $current = (SELECT current_product_entitlement, db_name FROM ONLY $workspace WHERE status != "archived");
      LET $linked = (SELECT ${CONTENT_SNAPSHOT_FIELDS} FROM ONLY $current.current_product_entitlement);
      LET $movePointer = false;
      LET $next = NONE;
      LET $snapshot = NONE;
      LET $causationId = NONE;
      USE DB ${this.contentDatabase};
      ${CONTENT_AUTHORITY_SQL}
      RETURN { snapshot: $target.id, generation: <option<string>>$generation };
      COMMIT TRANSACTION;
    `, { workspace: new StringRecordId(workspaceId) });
    const authority = Array.isArray(result) ? result.at(-2) as Row | null : null;
    if (typeof authority?.generation !== "string") return null;
    return { snapshotId: idOf(authority.snapshot), generation: authority.generation };
  }

  async contentSnapshot(workspaceId: string): Promise<(SnapshotRecord & { generation: string }) | null> {
    const authority = await this.reconcileContentEntitlement(workspaceId);
    if (!authority?.snapshotId) return null;
    const snapshot = await this.snapshotById(authority.snapshotId);
    return snapshot && { ...snapshot, generation: authority.generation };
  }

  async auditByKey(actor: string, idempotencyKey: string): Promise<AuditRecord | null> {
    const row = first(await (await this.db()).query(`SELECT * FROM product_entitlement_audit
      WHERE actor_subject = $actor AND idempotency_key = $idempotencyKey LIMIT 1;`, { actor, idempotencyKey }));
    if (!row || typeof row.action !== "string" || typeof row.request_digest !== "string") return null;
    return {
      action: row.action as AuditRecord["action"], requestDigest: row.request_digest,
      entitlementId: idOf(row.entitlement), productPlanRevisionId: idOf(row.product_plan_revision),
      assignmentItemId: idOf(row.assignment_item) ?? undefined,
    };
  }

  async insertAudit(row: AuditRecord & { actor: string; idempotencyKey: string; reason: string; workspaceId: string | null }): Promise<"ok" | "conflict"> {
    try {
      // 发布事务不能吞掉唯一键竞争，否则此前创建的版本/模板会被错误提交。
      const publication = row.action === "publish";
      const result = await this.atomicWrite(`INSERT ${publication ? "IGNORE " : ""}INTO product_entitlement_audit {
        actor_subject: $actor, action: $action, workspace: $workspace, reason: $reason, idempotency_key: $idempotencyKey,
        request_digest: $requestDigest, entitlement: $entitlement, product_plan_revision: $productPlanRevision,
        assignment_item: $assignmentItem
      } RETURN AFTER;`, {
        actor: row.actor, action: row.action, reason: row.reason, idempotencyKey: row.idempotencyKey, requestDigest: row.requestDigest,
        workspace: row.workspaceId ? new StringRecordId(row.workspaceId) : undefined,
        entitlement: row.entitlementId ? new StringRecordId(row.entitlementId) : undefined,
        productPlanRevision: row.productPlanRevisionId ? new StringRecordId(row.productPlanRevisionId) : undefined,
        assignmentItem: row.assignmentItemId ? new StringRecordId(row.assignmentItemId) : undefined,
      });
      return row.action === "publish" && !first(result) ? "conflict" : "ok";
    } catch (error) {
      if (row.action !== "publish" && isConflict(error)) return "conflict";
      throw error;
    }
  }

  async attachAuditEntitlement(actor: string, idempotencyKey: string, entitlementId: string): Promise<"ok" | "conflict"> {
    const updated = first(await this.atomicWrite(`UPDATE product_entitlement_audit SET entitlement = $entitlement
      WHERE actor_subject = $actor AND idempotency_key = $key AND entitlement = NONE RETURN AFTER;`, {
      actor, key: idempotencyKey, entitlement: new StringRecordId(entitlementId),
    }));
    if (updated) return "ok";
    const current = await this.auditByKey(actor, idempotencyKey);
    return current?.entitlementId === entitlementId ? "ok" : "conflict";
  }

  async resourceStatus(workspaceId: string): Promise<ResourceFact> {
    const db = await this.db();
    const workspace = first(await db.query(`SELECT applied_entitlement, desired_entitlement FROM $workspace;`, {
      workspace: new StringRecordId(workspaceId),
    }));
    const applied = await this.planOf(db, idOf(workspace?.applied_entitlement));
    const desired = await this.planOf(db, idOf(workspace?.desired_entitlement));
    const runtime = first(await db.query(`SELECT sync_state FROM workspace_quota_runtime WHERE workspace = $workspace LIMIT 1;`, {
      workspace: new StringRecordId(workspaceId),
    }));
    return {
      appliedPlanKey: applied?.key ?? null, appliedPlanName: applied?.name ?? null, appliedRevision: applied?.revision ?? null,
      desiredPlanKey: desired?.key ?? null, syncState: typeof runtime?.sync_state === "string" ? runtime.sync_state : null,
    };
  }

  private async planOf(db: Queryable, entitlementId: string | null): Promise<{ key: string; name: string; revision: number } | null> {
    if (!entitlementId) return null;
    const entitlement = first(await db.query(`SELECT plan_revision FROM $id;`, { id: new StringRecordId(entitlementId) }));
    const planRevisionId = idOf(entitlement?.plan_revision);
    if (!planRevisionId) return null;
    const planRevision = first(await db.query(`SELECT plan, revision FROM $id;`, { id: new StringRecordId(planRevisionId) }));
    const planId = idOf(planRevision?.plan);
    const revision = asNumber(planRevision?.revision);
    if (!planId || revision === null) return null;
    const plan = first(await db.query(`SELECT plan_key, display_name FROM $id;`, { id: new StringRecordId(planId) }));
    if (typeof plan?.plan_key !== "string" || typeof plan.display_name !== "string") return null;
    return { key: plan.plan_key, name: plan.display_name, revision };
  }

  private async mapSnapshot(row: Row | null): Promise<SnapshotRecord | null> {
    if (!row) return null;
    const id = idOf(row.id);
    const workspaceId = idOf(row.workspace);
    const revision = asNumber(row.revision);
    if (!id || !workspaceId || revision === null || typeof row.digest !== "string" || typeof row.summary !== "string") return null;
    const sources = Array.isArray(row.content_sources) ? row.content_sources.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const source = item as Row;
      const kind: "base" | "grant" | null = source.kind === "base" || source.kind === "grant" ? source.kind : null;
      const effectiveFrom = when(source.effective_from);
      if (!kind || typeof source.source_id !== "string" || typeof source.label !== "string" || !effectiveFrom) return [];
      return [{ kind, sourceId: source.source_id, label: source.label, effectiveFrom, effectiveUntil: when(source.effective_until) }];
    }) : [];
    const workspace = first(await (await this.db()).query(`SELECT slug FROM $workspace;`, { workspace: new StringRecordId(workspaceId) }));
    return {
      id, workspaceId, workspaceSlug: typeof workspace?.slug === "string" ? workspace.slug : "", revision, digest: row.digest, summary: row.summary,
      resolverVersion: typeof row.resolver_version === "string" ? row.resolver_version : "",
      baseSourceKind: row.base_source_kind === "subscription" || row.base_source_kind === "trial" ? row.base_source_kind : "none",
      baseSourceId: typeof row.base_source_id === "string" ? row.base_source_id : null,
      productPlanRevisionId: idOf(row.product_plan_revision),
      productPlanKey: typeof row.product_plan_key === "string" ? row.product_plan_key : null,
      productPlanName: typeof row.product_plan_name === "string" ? row.product_plan_name : null,
      productRevisionNumber: asNumber(row.product_revision_number),
      effectiveFrom: when(row.effective_from), effectiveUntil: when(row.effective_until),
      collections: collectionsOf(row.content_collections), actions: stringsOf(row.content_actions), sources,
      aiActions: stringsOf(row.ai_actions), features: featuresOf(row.features),
      correlationId: typeof row.correlation_id === "string" ? row.correlation_id : "",
    };
  }
}
