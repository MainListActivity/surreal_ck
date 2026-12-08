/**
 * 配额运营动作定义与 intent draft 组装（纯函数，可单测）。
 * 端点仍只做 fresh preflight → 202 持久化 intent → 状态轮询；本模块不绕过服务端
 * capability、preflight digest 或异步执行前的重新核验。
 */

export const QUOTA_OPS_ACTIONS = Object.freeze([
  { kind: "subscription_upsert", label: "设置手工/合同计划", description: "创建版本化 subscription assignment，经调和后生效。", capability: "subscription.manage", impact: "high" },
  { kind: "subscription_end", label: "结束计划分配", description: "结束当前 subscription，数据不会被删除。", capability: "subscription.manage", impact: "high" },
  { kind: "override_schedule", label: "排期额度调整", description: "建立有期限的版本化 override。", capability: "override.manage", impact: "high" },
  { kind: "override_end", label: "结束额度调整", description: "停止当前 override，恢复基础计划。", capability: "override.manage", impact: "high" },
  { kind: "reconcile_now", label: "立即调和", description: "唤醒 resolver 与 native policy reconciler。", capability: "reconcile.audit", impact: "normal" },
  { kind: "audit_now", label: "立即审计", description: "重新读取 native INFO 并更新观测状态。", capability: "reconcile.audit", impact: "normal" },
  { kind: "materialization_retry", label: "重试应用", description: "重新排队最近失败的 materialization operation。", capability: "reconcile.audit", impact: "normal" },
  { kind: "auto_reconcile_pause", label: "暂停自动调和", description: "暂停自动策略修复；不会解除 native enforcement。", capability: "reconcile.audit", impact: "high" },
  { kind: "auto_reconcile_resume", label: "恢复自动调和", description: "恢复自动策略调和并立即进入 pending。", capability: "reconcile.audit", impact: "normal" },
  { kind: "drift_reapply", label: "重新应用 desired", description: "用控制面 desired policy 覆盖外部漂移。", capability: "drift.manage", impact: "high" },
  { kind: "drift_to_override", label: "将漂移转为 override", description: "把经审核的差异建模为正式临时调整。", capability: "drift.manage", impact: "high" },
  { kind: "ledger_rebuild", label: "重建配额账本", description: "重建期间用量不可确认，数据库保持 fail-closed。", capability: "ledger.rebuild", impact: "high" },
]);

export function availableQuotaOpsActions(capabilities) {
  const granted = new Set(capabilities || []);
  return QUOTA_OPS_ACTIONS.filter((action) => granted.has(action.capability));
}

export function quotaActionDefinition(kind) {
  return QUOTA_OPS_ACTIONS.find((action) => action.kind === kind) || null;
}

export function quotaActionRequiresPlan(kind) {
  return kind === "subscription_upsert";
}

export function quotaActionRequiresOverride(kind) {
  return kind === "override_schedule" || kind === "drift_to_override";
}

function semanticQuotaRuleKey(resource) {
  if (resource?.selector?.kind !== "regex") return resource?.key || "";
  const matchedTable = resource.selector.matched_tables?.find((table) => resource.key.endsWith(`:${table}`));
  return matchedTable ? resource.key.slice(0, -(matchedTable.length + 1)) : resource.key;
}

export function overrideRuleOptions(resources) {
  const options = new Map();
  for (const resource of resources || []) {
    const key = semanticQuotaRuleKey(resource);
    if (!key || options.has(key)) continue;
    const selector = resource.selector?.kind === "regex"
      ? `regex:${resource.selector.pattern ?? resource.selector.description ?? ""}`
      : resource.selector?.description || resource.key;
    options.set(key, `${resource.label || resource.key} · ${selector}`);
  }
  return [...options].map(([key, label]) => ({ key, label }));
}

export function newQuotaRequestId() {
  return `ops-${Date.now().toString(36)}-${crypto.randomUUID()}`;
}

function isoDateTime(value, field) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error(`${field} 不是有效时间`);
  return date.toISOString();
}

function optionalIsoDateTime(value) {
  return value ? isoDateTime(value, "到期时间") : undefined;
}

function finiteLimit(value, unlimited) {
  if (unlimited) return { kind: "unlimited" };
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("目标上限必须是非负整数，或选择不限");
  return { kind: "finite", value: parsed };
}


export function quotaBillingAccountInput(fieldValue, fallback) {
  if (fieldValue === null || fieldValue === undefined) return fallback || "";
  return String(fieldValue).trim();
}

export function buildQuotaIntentInput({
  kind,
  workspaceRecord,
  billingAccountRecord,
  planRevision,
  assignmentSource,
  subscriptionRecord,
  subscriptionEndStatus,
  overrideRuleKey,
  overrideLimit,
  overrideUnlimited,
  overrideExpiresAt,
}) {
  if (!workspaceRecord) throw new Error("工作区 record id 缺失");
  if (kind === "subscription_upsert") {
    if (!planRevision) throw new Error("目标计划 revision 缺失");
    if (!billingAccountRecord) throw new Error("Billing account record 缺失");
    return {
      mode: assignmentSource === "contract" ? "contract_assignment" : "manual_assignment",
      source: assignmentSource === "contract" ? "contract" : "manual",
      workspace: workspaceRecord,
      billing_account: billingAccountRecord || "",
      plan_revision: planRevision,
      status: "active",
    };
  }
  if (kind === "subscription_end") {
    if (!subscriptionRecord) throw new Error("当前工作区没有可结束的 subscription");
    return {
      workspace: workspaceRecord,
      subscription: subscriptionRecord,
      status: subscriptionEndStatus || "canceled",
    };
  }
  if (quotaActionRequiresOverride(kind)) {
    if (!overrideRuleKey) throw new Error("目标 rule key 缺失");
    return {
      workspace: workspaceRecord,
      patches: [{
        rule_key: overrideRuleKey,
        action: "replace",
        limit: finiteLimit(overrideLimit, Boolean(overrideUnlimited)),
      }],
      ...(overrideExpiresAt ? { expires_at: optionalIsoDateTime(overrideExpiresAt) } : {}),
    };
  }
  return { workspace: workspaceRecord };
}

export function buildQuotaIntentDraft({ view, action, input, requestId, customerReason, operatorReason, effectiveAt, billingAccountRecord }) {
  const workspace = view?.operator?.workspace_record;
  const workspaceSlug = view?.workspace?.slug;
  if (!workspace || !workspaceSlug) throw new Error("运营视图缺少工作区定位");
  if (!action?.kind) throw new Error("请选择运营动作");
  if (!String(customerReason || "").trim()) throw new Error("客户可见原因不能为空");
  if (!String(operatorReason || "").trim()) throw new Error("内部原因不能为空");
  if (!String(requestId || "").trim()) throw new Error("幂等 request id 不能为空");
  return {
    kind: action.kind,
    workspaceSlug,
    workspace,
    ...((billingAccountRecord ?? view.operator.billing_account_record) ? { billingAccount: billingAccountRecord ?? view.operator.billing_account_record } : {}),
    requestId: String(requestId).trim(),
    customerReason: String(customerReason).trim(),
    operatorReason: String(operatorReason).trim(),
    effectiveAt: isoDateTime(effectiveAt, "生效时间"),
    input,
  };
}

export function intentTerminal(state) {
  return state === "processed" || state === "terminal_failed";
}
