import { PRODUCT_ENTITLEMENT_RESOLVER_VERSION, type ProductEntitlementView } from "@surreal-ck/shared";
import { canonicalSha256 } from "../quota/canonical";
import { isHostedProductPlan } from "./hosted-cycle";

export type NamedCollection = { key: string; label: string };
export type FeatureValue = { key: string; enabled: boolean; limit: number | null };
export type ContentSource = ProductEntitlementView["content"]["sources"][number];

export type ProductRevisionBody = {
  id: string;
  planKey: string;
  planName: string;
  revision: number;
  collections: NamedCollection[];
  actions: string[];
  aiActions: string[];
  features: FeatureValue[];
};

export type SubscriptionFact = {
  itemId: string;
  status: "scheduled" | "active" | "ended";
  effectiveFrom: string;
  effectiveUntil: string | null;
  productPlanRevisionId: string | null;
  subscriptionId: string;
  billingAccountKey: string;
  subscriptionStatus: "pending" | "trialing" | "active" | "past_due" | "paused" | "canceled" | "expired";
  /**
   * 订阅级付费周期身份（LCA08 R2）：取订阅自身的 current_period_start /
   * current_period_end（缺省回退 paid_through / item 窗口）。周期身份独立于
   * 周期内升级产生的订阅项窗口，保证周期内升级不换周期键。
   */
  cycleFrom: string | null;
  cycleUntil: string | null;
  seatQuantity?: number;
  hostedChange?: { key: string; effectiveAt: string };
  trialConversion?: { sourceId: string; at: string; eventKey: string };
};

export type ContentGrantFact = {
  id: string;
  label: string;
  collections: NamedCollection[];
  actions: string[];
  effectiveFrom: string;
  effectiveUntil: string | null;
};

export type ResourceFact = {
  appliedPlanKey: string | null;
  appliedPlanName: string | null;
  appliedRevision: number | null;
  desiredPlanKey: string | null;
  syncState: string | null;
};

export type ResolveFacts = {
  now: string;
  subscription: SubscriptionFact | null;
  productRevision: ProductRevisionBody | null;
  grants: readonly ContentGrantFact[];
};

export type EntitlementDraft = {
  digest: string;
  summary: string;
  resolverVersion: string;
  baseSourceKind: "subscription" | "trial" | "none";
  baseSourceId: string | null;
  productPlanRevisionId: string | null;
  productPlanKey: string | null;
  productPlanName: string | null;
  productRevisionNumber: number | null;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  collections: NamedCollection[];
  actions: string[];
  sources: ContentSource[];
  aiActions: string[];
  features: FeatureValue[];
  correlationId: string;
};

function activeWindow(now: string, from: string, until: string | null): boolean {
  return from <= now && (until === null || until > now);
}

function usableBase(now: string, subscription: SubscriptionFact | null, revision: ProductRevisionBody | null): SubscriptionFact | null {
  if (!subscription) return null;
  if (subscription.status !== "active") return null;
  if (!activeWindow(now, subscription.effectiveFrom, subscription.effectiveUntil)) return null;
  if (subscription.subscriptionStatus === "active") return subscription;
  if (subscription.subscriptionStatus === "trialing") return subscription;
  if (subscription.subscriptionStatus === "past_due" && isHostedProductPlan(revision?.planKey)) return subscription;
  return null;
}

function uniqueCollections(items: NamedCollection[]): NamedCollection[] {
  const byKey = new Map<string, NamedCollection>();
  for (const item of items) byKey.set(item.key, item);
  return [...byKey.values()].sort((left, right) => left.key.localeCompare(right.key));
}

export function resolveEntitlement(facts: ResolveFacts): EntitlementDraft {
  const subscription = usableBase(facts.now, facts.subscription, facts.productRevision);
  const linked = subscription?.productPlanRevisionId
    && facts.productRevision
    && facts.productRevision.id === subscription.productPlanRevisionId
    ? facts.productRevision
    : null;
  const kind: "subscription" | "trial" | "none" = subscription && linked
    ? (subscription.subscriptionStatus === "trialing" ? "trial" : "subscription")
    : "none";
  const grants = (kind === "none" ? [] : facts.grants.filter((grant) =>
    activeWindow(facts.now, grant.effectiveFrom, grant.effectiveUntil)))
    .sort((left, right) => left.id.localeCompare(right.id));
  const collections = kind === "none" ? [] : uniqueCollections([
    ...(linked?.collections ?? []),
    ...grants.flatMap((grant) => grant.collections),
  ]);
  const actions = kind === "none" ? [] : [...new Set([
    ...(linked?.actions ?? []),
    ...grants.flatMap((grant) => grant.actions),
  ])].sort();
  const sources: ContentSource[] = [];
  if (linked && subscription) {
    sources.push({
      kind: "base",
      sourceId: subscription.subscriptionId,
      label: linked.planName,
      effectiveFrom: subscription.effectiveFrom,
      effectiveUntil: subscription.effectiveUntil,
    });
  }
  for (const grant of grants) {
    sources.push({
      kind: "grant",
      sourceId: grant.id,
      label: grant.label,
      effectiveFrom: grant.effectiveFrom,
      effectiveUntil: grant.effectiveUntil,
    });
  }
  sources.sort((left, right) => left.kind.localeCompare(right.kind) || left.sourceId.localeCompare(right.sourceId));
  const features = (linked?.features ?? [])
    .map((feature) => ({ ...feature }))
    .sort((left, right) => left.key.localeCompare(right.key));
  // 旧快照的摘要参与 digest；保留原值以免展示变更触发快照重算。
  const summary = collections.length === 0
    ? "无有效内容授权"
    : `${linked?.planName ?? "产品套餐"} · ${collections.map((item) => item.label).join("、")} · 授权投影待交付`;
  const draft = {
    summary,
    resolverVersion: PRODUCT_ENTITLEMENT_RESOLVER_VERSION,
    baseSourceKind: kind,
    baseSourceId: kind === "none" ? null : subscription?.subscriptionId ?? null,
    productPlanRevisionId: linked?.id ?? null,
    productPlanKey: linked?.planKey ?? null,
    productPlanName: linked?.planName ?? null,
    productRevisionNumber: linked?.revision ?? null,
    effectiveFrom: linked && subscription ? subscription.effectiveFrom : null,
    effectiveUntil: linked && subscription ? subscription.effectiveUntil : null,
    collections,
    actions,
    sources,
    aiActions: linked ? [...linked.aiActions].sort() : [],
    features,
  };
  return { ...draft, correlationId: "", digest: canonicalSha256(draft) };
}

function resourceStatus(resource: ResourceFact): ProductEntitlementView["resource"]["status"] {
  if (!resource.appliedPlanKey && resource.desiredPlanKey) return "pending";
  if (resource.appliedPlanKey && resource.desiredPlanKey && resource.appliedPlanKey !== resource.desiredPlanKey) return "pending";
  if (resource.appliedPlanKey) return "applied";
  return "unknown";
}

export function toView(workspaceSlug: string, revision: number, draft: EntitlementDraft, resource: ResourceFact): ProductEntitlementView {
  const hasContent = draft.collections.length > 0;
  return {
    workspaceSlug,
    revision,
    resolverVersion: draft.resolverVersion,
    effectiveFrom: draft.effectiveFrom,
    effectiveUntil: draft.effectiveUntil,
    baseSource: {
      kind: draft.baseSourceKind,
      sourceId: draft.baseSourceId,
      planKey: draft.productPlanKey,
      planName: draft.productPlanName,
      planRevision: draft.productRevisionNumber,
    },
    content: {
      projectionStatus: hasContent ? "pending_delivery" : "none",
      consumesAiAllowance: false,
      collections: draft.collections,
      actions: draft.actions,
      sources: draft.sources,
      // LCA13：核验由运营视图注入（getForOperator）；基础视图显式为 null。
      projection: null,
    },
    ai: {
      actions: draft.aiActions,
      consumableAllowance: null,
      ledger: "unavailable",
    },
    features: draft.features,
    resource: {
      appliedPlanKey: resource.appliedPlanKey,
      appliedPlanName: resource.appliedPlanName,
      appliedRevision: resource.appliedRevision,
      desiredPlanKey: resource.desiredPlanKey,
      syncState: resource.syncState,
      status: resourceStatus(resource),
    },
  };
}
