import { describe, expect, test } from "bun:test";
import {
  availableQuotaOpsActions,
  capacityPresentation,
  overrideRuleOptions,
  formatQuotaAiActions,
  formatQuotaCount,
  formatQuotaDate,
  isIntentTerminal,
  productEntitlementPresentation,
  productPlanLabel,
  resourcePlanLabel,
  quotaApiErrorMessage,
  quotaExceededMessage,
  quotaResourceLabel,
  customerQuotaHighlights,
  statusCards,
  summarizeQuotaMatches,
} from "./presentation";
import { QuotaApiError } from "./client";

describe("quota UI presentation", () => {
  test("旧资源名不冒充商业商品；只凭实际商品键显示现售名", () => {
    expect(resourcePlanLabel("Trial", "trial", "zh")).toBe("试用资源规则");
    expect(resourcePlanLabel("Trial", "trial", "en")).toBe("Trial resource rules");
    expect(resourcePlanLabel("Custom trial", "private-plan", "zh")).toBe("Custom trial");
    expect(resourcePlanLabel("Trial v4", "trial_v4", "zh")).toBe("试用资源规则");
    expect(resourcePlanLabel("Trial v4", "trial_v4", "en")).toBe("Trial resource rules");
    expect(resourcePlanLabel("Max", "max", "en")).toBe("Workspace resource rules");
    expect(resourcePlanLabel("Max", "max_v4", "zh")).toBe("工作区资源规则");
    expect(productPlanLabel("Max", "hosted_team", "zh")).toBe("Hosted Team");
    expect(productPlanLabel("Max", "hosted_business", "en")).toBe("Hosted Business");
    expect(productPlanLabel("Pro", "pro", "zh")).toBe("历史套餐");
    expect(productPlanLabel("律师 Pro", "lawyer_pro", "en")).toBe("Legacy plan");
    expect(productPlanLabel("Pro 试用", "pro_trial", "zh")).toBe("Pro 试用");
  });
  test("读取运营维护的英文显示名并逐项回退，中文仍用原名", () => {
    const product = {
      effectiveFrom: "2026-12-06T00:00:00.000Z",
      effectiveUntil: "2027-01-06T00:00:00.000Z",
      baseSource: { planName: "试用验收夹具", planNameEn: "Trial acceptance fixture" },
      content: {
        projectionStatus: "delivered",
        collections: [
          { key: "synthetic", label: "开放合成集", labelEn: "Open synthetic collection" },
          { key: "local", label: "客户配置名称" },
        ],
      },
      ai: { ledger: "unavailable" },
      resource: { status: "unknown", syncState: null },
    } satisfies Parameters<typeof productEntitlementPresentation>[0];
    expect(productEntitlementPresentation(product, "en")).toMatchObject({
      summary: "Trial acceptance fixture · Open synthetic collection, 客户配置名称",
      projection: "Delivered",
      contentDetail: "Delivered · Starts 2026-12-06 · Ends 2027-01-06",
    });
    expect(productEntitlementPresentation(product, "zh").summary).toBe("试用验收夹具 · 开放合成集、客户配置名称");
  });

  test("localizes all AI actions without leaking unknown keys", () => {
    expect(formatQuotaAiActions(["generate", "research"], "zh")).toBe("生成、研究");
    expect(formatQuotaAiActions(["generate", "research"], "en")).toBe("Generate, Research");
    expect(formatQuotaAiActions(["constructor"], "zh")).toBe("未知 AI 动作");
    expect(formatQuotaAiActions([], "en")).toBe("No AI actions in the current version");
  });

  test("translates entitlement status without changing configured plan and collection names", () => {
    const product = {
      effectiveFrom: "2026-12-06T00:00:00.000Z",
      effectiveUntil: "2027-01-06T00:00:00.000Z",
      baseSource: { planName: "Pro 试用" },
      content: { projectionStatus: "delivered", collections: [{ key: "fixture", label: "开放合成集" }] },
      ai: { ledger: "unavailable" },
      resource: { status: "applied", syncState: "in_sync" },
    } satisfies Parameters<typeof productEntitlementPresentation>[0];
    expect(productEntitlementPresentation(product, "en")).toEqual({
      summary: "Pro 试用 · 开放合成集",
      projection: "Delivered",
      contentDetail: "Delivered · Starts 2026-12-06 · Ends 2027-01-06",
      aiLedger: "No AI credit ledger available",
      resourceStatus: "Applied · In sync",
    });
    expect(productEntitlementPresentation(product, "zh")).toEqual({
      summary: "Pro 试用 · 开放合成集",
      projection: "已交付",
      contentDetail: "已交付 · 生效 2026-12-06 · 到期 2027-01-06",
      aiLedger: "尚无可用 AI 额度账本",
      resourceStatus: "已生效 · 已同步",
    });
    expect(productEntitlementPresentation({
      ...product,
      content: { projectionStatus: "none", collections: [] },
      resource: { status: "unknown", syncState: null },
    }, "en")).toMatchObject({
      summary: "No active content entitlement",
      projection: "No active content entitlement",
      contentDetail: null,
      resourceStatus: "Not applied",
    });
    expect(productEntitlementPresentation({
      ...product,
      content: { projectionStatus: "unconfirmed", collections: [{ key: "fixture", label: "授权投影待交付" }] },
      ai: { ledger: "ok" },
      resource: { status: "pending", syncState: "applying" },
    }, "en")).toEqual({
      summary: "Pro 试用 · 授权投影待交付",
      projection: "Content delivery could not be confirmed",
      contentDetail: "Content delivery could not be confirmed · Starts 2026-12-06 · Ends 2027-01-06",
      aiLedger: "AI credit ledger available",
      resourceStatus: "Syncing · Applying",
    });
    const empty = { ...product, content: { ...product.content, projectionStatus: "no_available_content" as const } };
    expect(productEntitlementPresentation(empty, "en").projection).toBe("No available content in scope");
    expect(productEntitlementPresentation(empty, "zh").projection).toBe("授权范围内暂无可用内容");
    expect(productEntitlementPresentation(empty, "zh").contentDetail).toBe("授权范围内暂无可用内容 · 生效 2026-12-06 · 到期 2027-01-06");
  });

  test("quota status, dates and counts follow the selected language", () => {
    expect(statusCards({ capacity: "normal", compliance: "compliant", sync: "in_sync", service_mode: "standard", ledger: "ready" }, "en")
      .map(({ label }) => label)).toEqual(["Capacity normal", "Compliant", "In sync", "Standard service"]);
    const date = new Date(2026, 11, 5, 12, 30);
    expect(formatQuotaDate(date.toISOString(), "en"))
      .toBe(new Intl.DateTimeFormat("en-US", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date));
    expect(formatQuotaCount(null, "en")).toBe("Not yet verified");
    expect(formatQuotaCount(1234, "en")).toBe("1,234");
  });


  test.each([
    ["lapsed", "canceled", false, "已取消", "canceled"],
    ["lapsed", null, true, "试用已到期", "trial has ended"],
    ["lapsed", "past_due", false, "尚未完成续费", "payment is overdue"],
    ["writable", "active", false, "按当前套餐", "under the current plan"],
  ] as const)("%s / %s 使用写入状态而不是滞后的配额服务模式", (writeStatus, subscriptionStatus, trialEnded, zhReason, enReason) => {
    const snapshot = { capacity: "normal", compliance: "compliant", sync: "in_sync", service_mode: "standard", ledger: "ready" } as const;
    const access = { writeStatus, subscriptionStatus, trialEnded };
    const zh = statusCards(snapshot, "zh", access).find((card) => card.key === "service");
    const en = statusCards(snapshot, "en", access).find((card) => card.key === "service");
    expect(zh?.label).toBe(writeStatus === "lapsed" ? "只读" : "标准服务");
    expect(en?.label).toBe(writeStatus === "lapsed" ? "Read-only" : "Standard service");
    expect(zh?.description).toContain(zhReason);
    expect(en?.description).toContain(enReason);
  });

  test("wide regex matches are deduplicated and bounded to three visible names", () => {
    const names = Array.from({ length: 100 }, (_, i) => `table_${i}`);
    expect(summarizeQuotaMatches([...names, names[0]])).toEqual({ names: names.slice(0, 3), more: 97 });
    expect(summarizeQuotaMatches([])).toEqual({ names: [], more: 0 });
  });

  test("shows three understandable business limits instead of hundreds of physical names", () => {
    type Resource = Parameters<typeof customerQuotaHighlights>[0][number];
    const finite = (key: string, used: number | null, limit: number): Resource => ({
      key, resource: key === "entity-tables" ? "table" : key.startsWith("entity-fields") ? "field" : "record",
      label: `internal ${key}`, selector: { kind: "regex", description: "internal pattern" },
      usage: { kind: "finite", used, limit, remaining: used === null ? null : Math.max(0, limit - used),
        over_by: used === null ? null : Math.max(0, used - limit), utilization_percent: used === null ? null : used / limit * 100,
        at_limit: used === null ? null : used === limit, over_limit: used === null ? null : used > limit },
    });
    const input = [finite("entity-tables", 2, 20), finite("entity-fields:ent_a", 5, 10),
      finite("entity-fields:ent_b", 8, 8), finite("entity-records:ent_a", 70, 100),
      finite("entity-records:ent_b", null, 100), ...Array.from({ length: 241 }, (_, i) => finite(`fallback-record:internal_${i}`, 100, 10))];
    const result = customerQuotaHighlights(input);
    expect(result).toHaveLength(3);
    expect(result.map(({ key, usage, perTable, incomplete }) => [key, usage.used, perTable, incomplete])).toEqual([
      ["entity-tables", 2, false, false], ["entity-fields", 8, true, false], ["entity-records", 70, true, true],
    ]);
    expect(result[1].usage).toMatchObject({ limit: 8, at_limit: true, utilization_percent: 100 });
    expect(JSON.stringify(result)).not.toMatch(/ent_[ab]|internal|fallback/);
    expect(customerQuotaHighlights([finite("entity-fields", null, 10)])[0]).toMatchObject({ incomplete: true, usage: { used: null } });
    expect(customerQuotaHighlights(input.slice(5))).toEqual([]);
    const unlimited = (key: string, used: string): Resource => ({ ...finite(key, null, 10),
      usage: { kind: "unlimited", used, utilization_percent: null, at_limit: false, over_limit: false } });
    expect(customerQuotaHighlights([unlimited("entity-records:ent_a", "9007199254740992"),
      unlimited("entity-records:ent_b", "9007199254740993")])[0].usage).toMatchObject({ kind: "unlimited", used: "9007199254740993" });
    expect(input).toHaveLength(246);
  });

  test("describes built-in resource rules in English without translating custom labels or table names", () => {
    const rule = { key: "fallback-field:activity_event", label: "其他表字段 · activity_event" };
    expect(quotaResourceLabel(rule, "en")).toBe("Fields in other tables · activity_event");
    expect(quotaResourceLabel(rule, "zh")).toBe(rule.label);
    expect(quotaResourceLabel({ ...rule, label: "Custom fields" }, "en")).toBe("Custom fields");
  });
  test("at_limit and over_limit stay distinct", () => {
    expect(capacityPresentation("at_limit").label).toBe("已用满");
    expect(capacityPresentation("over_limit").label).toBe("已超额");
    expect(capacityPresentation("unknown").description).toContain("不能将未知视为 0");
  });

  test("operator actions compose by fine-grained capabilities", () => {
    const actions = availableQuotaOpsActions([
      "quota.read",
      "override.manage",
      "reconcile.audit",
    ]);
    expect(actions.some((action) => action.kind === "override_schedule")).toBe(true);
    expect(actions.some((action) => action.kind === "audit_now")).toBe(true);
    expect(actions.some((action) => action.kind === "subscription_upsert")).toBe(false);
    expect(actions.some((action) => action.kind === "ledger_rebuild")).toBe(false);
  });

  test("unknown counts and rate limit have explicit language", () => {
    expect(formatQuotaCount(null)).toBe("暂不可确认");
    expect(quotaApiErrorMessage(
      new QuotaApiError(429, "quota-refresh-rate-limited", "rate"),
    )).toContain("10 秒");
  });

  test("only processed and terminal_failed stop operation tracking", () => {
    expect(isIntentTerminal("processed")).toBe(true);
    expect(isIntentTerminal("terminal_failed")).toBe(true);
    expect(isIntentTerminal("failed")).toBe(false);
    expect(isIntentTerminal("processing")).toBe(false);
  });

  test("regex-expanded resources map back to one semantic override rule", () => {
    expect(overrideRuleOptions([
      {
        key: "record/ent:ent_claim",
        resource: "record",
        label: "实体记录",
        selector: {
          kind: "regex",
          description: "ent 开头的表",
          pattern: "^ent_",
          matched_tables: ["ent_claim", "ent_party"],
        },
        usage: {
          kind: "finite",
          limit: 100,
          used: 10,
          remaining: 90,
          over_by: 0,
          utilization_percent: 10,
          at_limit: false,
          over_limit: false,
        },
      },
      {
        key: "record/ent:ent_party",
        resource: "record",
        label: "实体记录",
        selector: {
          kind: "regex",
          description: "ent 开头的表",
          pattern: "^ent_",
          matched_tables: ["ent_claim", "ent_party"],
        },
        usage: {
          kind: "finite",
          limit: 100,
          used: 20,
          remaining: 80,
          over_by: 0,
          utilization_percent: 20,
          at_limit: false,
          over_limit: false,
        },
      },
    ])).toEqual([{
      key: "record/ent",
      label: "实体记录 · 正则 ^ent_",
    }]);
  });
});

describe("quotaExceededMessage", () => {
  test("管理员视图显示资源类型、当前用量与上限，且不提升级计划", () => {
    const text = quotaExceededMessage([
      { resource: "record", limit: 6, current: 6 },
      { resource: "table", limit: 1, current: 1 },
    ]);
    expect(text).toContain("记录数量：当前 6，上限 6");
    expect(text).toContain("数据表数量：当前 1，上限 1");
    expect(text).toContain("邀请人");
    expect(text).not.toContain("升级");
  });

  test("参与者视图只有资源类型，不泄露用量数字", () => {
    const text = quotaExceededMessage([{ resource: "field" }]);
    expect(text).toContain("字段数量已达到上限");
    expect(text).not.toMatch(/当前 \d|上限 \d/);
    expect(text).not.toContain("升级");
  });

  test("无违规项时仍给出可操作的引导", () => {
    const text = quotaExceededMessage([]);
    expect(text).toContain("邀请人");
    expect(text).not.toContain("升级");
  });
});

test("只读期间的容量卡不提示删除", () => {
  const snapshot = { capacity: "over_limit", compliance: "over_limit", sync: "in_sync", service_mode: "standard", ledger: "ready" } as const;
  for (const language of ["en", "zh"] as const) {
    const cards = statusCards(snapshot, language, { writeStatus: "lapsed", trialEnded: true, subscriptionStatus: "trialing" });
    expect(cards[0].description).not.toMatch(/delete|删除/iu);
    expect(cards[0].tone).toBe(statusCards(snapshot, language)[0].tone);
  }
});
