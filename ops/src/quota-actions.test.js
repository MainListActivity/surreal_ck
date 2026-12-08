import { describe, expect, test } from "bun:test";
import {
  availableQuotaOpsActions,
  buildQuotaIntentDraft,
  buildQuotaIntentInput,
  intentTerminal,
  overrideRuleOptions,
  quotaBillingAccountInput,
} from "./quota-actions.js";

describe("配额运营动作迁移", () => {
  test("按运营 capability 过滤动作，读权限不隐含高权动作", () => {
    expect(availableQuotaOpsActions(["quota.read"])).toEqual([]);
    expect(availableQuotaOpsActions(["subscription.manage"]).map((action) => action.kind)).toEqual(["subscription_upsert", "subscription_end"]);
    expect(availableQuotaOpsActions(["reconcile.audit"]).map((action) => action.kind)).toEqual([
      "reconcile_now", "audit_now", "materialization_retry", "auto_reconcile_pause", "auto_reconcile_resume",
    ]);
  });

  test("regex 资源聚合成稳定 override rule key", () => {
    const options = overrideRuleOptions([
      { key: "record:table:workbook", resource: "record", label: "记录", selector: { kind: "regex", pattern: "^workbook_.*$", matched_tables: ["workbook"] }, usage: {} },
      { key: "record:table:workbook_two", resource: "record", label: "记录", selector: { kind: "regex", pattern: "^workbook_.*$", matched_tables: ["workbook_two"] }, usage: {} },
      { key: "table", resource: "table", label: "数据表", selector: { kind: "exact", description: "table count" }, usage: {} },
    ]);
    expect(options).toEqual([
      { key: "record:table", label: "记录 · regex:^workbook_.*$" },
      { key: "table", label: "数据表 · table count" },
    ]);
  });

  test("billing account 只在字段缺失时回退；运营清空输入不回退", () => {
    expect(quotaBillingAccountInput(null, "billing_account:current")).toBe("billing_account:current");
    expect(quotaBillingAccountInput(undefined, "billing_account:current")).toBe("billing_account:current");
    expect(quotaBillingAccountInput("  billing_account:other  ", "billing_account:current")).toBe("billing_account:other");
    expect(quotaBillingAccountInput("", "billing_account:current")).toBe("");
  });

  test("subscription upsert/end 与 override 输入保持旧运营台形状", () => {
    expect(buildQuotaIntentInput({
      kind: "subscription_upsert", workspaceRecord: "workspace:w", billingAccountRecord: "billing_account:b",
      planRevision: "quota_plan_revision:p", assignmentSource: "contract",
    })).toEqual({
      mode: "contract_assignment", source: "contract", workspace: "workspace:w", billing_account: "billing_account:b",
      plan_revision: "quota_plan_revision:p", status: "active",
    });
    expect(() => buildQuotaIntentInput({
      kind: "subscription_upsert", workspaceRecord: "workspace:w", planRevision: "quota_plan_revision:p",
    })).toThrow("Billing account record 缺失");
    expect(buildQuotaIntentInput({
      kind: "subscription_end", workspaceRecord: "workspace:w", subscriptionRecord: "quota_subscription:s", subscriptionEndStatus: "paused",
    })).toEqual({ workspace: "workspace:w", subscription: "quota_subscription:s", status: "paused" });
    expect(buildQuotaIntentInput({
      kind: "override_schedule", workspaceRecord: "workspace:w", overrideRuleKey: "record:table", overrideLimit: "11", overrideExpiresAt: "2026-12-31T10:00",
    })).toEqual({
      workspace: "workspace:w",
      patches: [{ rule_key: "record:table", action: "replace", limit: { kind: "finite", value: 11 } }],
      expires_at: new Date("2026-12-31T10:00").toISOString(),
    });
    expect(buildQuotaIntentInput({
      kind: "drift_to_override", workspaceRecord: "workspace:w", overrideRuleKey: "record:table", overrideUnlimited: true,
    }).patches[0].limit).toEqual({ kind: "unlimited" });
  });

  test("draft 强制 fresh preflight 所需的定位、原因、幂等键和 effectiveAt", () => {
    const view = {
      workspace: { slug: "acme" },
      operator: { workspace_record: "workspace:w", billing_account_record: "billing_account:b" },
    };
    const draft = buildQuotaIntentDraft({
      view,
      action: { kind: "audit_now" },
      input: { workspace: "workspace:w" },
      requestId: " req-1 ",
      customerReason: " 客户原因 ",
      operatorReason: " 内部工单 ",
      effectiveAt: "2026-12-08T08:00",
    });
    expect(draft).toEqual({
      kind: "audit_now", workspaceSlug: "acme", workspace: "workspace:w", billingAccount: "billing_account:b",
      requestId: "req-1", customerReason: "客户原因", operatorReason: "内部工单",
      effectiveAt: new Date("2026-12-08T08:00").toISOString(), input: { workspace: "workspace:w" },
    });
    for (const patch of [{ customerReason: "" }, { operatorReason: "" }, { requestId: "" }]) {
      expect(() => buildQuotaIntentDraft({
        view, action: { kind: "audit_now" }, input: {}, requestId: "r", customerReason: "c", operatorReason: "o", ...patch,
      })).toThrow();
    }
  });

  test("终态只认 processed/terminal_failed", () => {
    expect(intentTerminal("processed")).toBe(true);
    expect(intentTerminal("terminal_failed")).toBe(true);
    expect(intentTerminal("failed")).toBe(false);
    expect(intentTerminal("processing")).toBe(false);
  });
});
