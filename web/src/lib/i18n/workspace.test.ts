import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "svelte/compiler";
import ts from "typescript";
import { issueText, trialCapacityLabel, trialExclusion, trialExpiryNotice, trialFormat, trialStartIssue } from "./workspace";
import { workspaceEn } from "./workspace.en";
import { workspaceZh } from "./workspace.zh";
import { trialText } from "./trial-text";
import { quotaMessages } from "./quota";
import { trialTextZh } from "./trial-text.zh";

test("恢复试用仅显示开通反馈，关闭对话框不暗示取消后台任务", () => {
  const screen = readFileSync(new URL("../../components/CreateWorkspaceDialog.svelte", import.meta.url), "utf8");
  expect(screen).toMatch(/\{#if !jobId && !submitting && !pendingEnter\}\s*\{#if loading\}<p role="status">\{copy.checkingEligibility\}/u);
  expect(screen).toContain("{jobId || submitting || pendingEnter ? copy.close : copy.cancel}");
  expect(workspaceZh.close).toBe("关闭");
  expect(workspaceEn.restoredRequest).not.toContain("trial clock");
  expect(workspaceEn.trialAllowance("120", "10")).toContain("120 AI credits");
});

test("翻译已知试用夹具和到期说明，保留运营配置的其他名称", () => {
  expect(trialText(trialTextZh.qaCollection, "en")).toBe("LCA06 Open Synthetic Collection");
  expect(trialText(trialTextZh.qaPlan, "en")).toBe("Pro trial (QA fixture)");
  expect(trialText(trialTextZh.retention, "en")).toContain("You keep your work after the trial ends");
  expect(trialText(trialTextZh.retention, "zh")).toBe(trialTextZh.retention);
  const legacyRetention = "到期直接进入保留模式，自己的成果保留；全文和追问使用当前权限。新付费来源不继承旧试用余额。";
  expect(trialText(legacyRetention, "zh")).toBe(trialTextZh.retention);
  expect(trialText(legacyRetention, "en")).toContain("read-only");
  expect(trialText(legacyRetention, "en")).not.toContain("follow-up");
  expect(trialText("运营配置集合", "en")).toBe("运营配置集合");
});

const migrated = [
  "components/WorkspaceSwitcherPanel.svelte",
  "components/WorkspaceLanguagePicker.svelte",
  "components/AccountActions.svelte",
  "components/CreateWorkspaceDialog.svelte",
  "screens/NoWorkspaceScreen.svelte",
  "screens/WorkspaceBillingScreen.svelte",
  "screens/WorkspaceBillingDetails.svelte",
  "lib/switch-workspace-panel.ts",
  "lib/workspace-billing.ts",
  "lib/i18n/billing.ts",
  "lib/i18n/workspace.ts",
];

const migratedAi = [
  "components/AiDrawer.svelte",
  "components/DashboardDraftCard.svelte",
  "components/JijiAssistant.svelte",
  "components/ResearchPanel.svelte",
  "components/RowPatchCard.svelte",
  "lib/i18n/ai.ts",
  "lib/i18n/ai.en.ts",
];

const han = /\p{Script=Han}/u;

function hardcodedChinese(filename: string, content: string): string[] {
  const violations: string[] = [];
  function record(value: unknown, offset: number) {
    if (typeof value === "string" && han.test(value)) {
      violations.push(`${filename}:${content.slice(0, offset).split("\n").length}: ${value.trim()}`);
    }
  }

  if (filename.endsWith(".svelte")) {
    function visit(node: unknown): void {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (!node || typeof node !== "object") return;
      const fields = node as Record<string, unknown>;
      const offset = typeof fields.start === "number" ? fields.start : 0;
      if (fields.type === "Text") record(fields.data, offset);
      if (fields.type === "Literal") record(fields.value, offset);
      if (fields.type === "TemplateElement" && fields.value && typeof fields.value === "object" && "cooked" in fields.value) {
        record(fields.value.cooked, offset);
      }
      for (const [key, value] of Object.entries(fields)) {
        if (key !== "metadata" && key !== "loc" && key !== "comments") visit(value);
      }
    }
    const ast = parse(content, { modern: true });
    visit(ast.fragment);
    visit(ast.instance?.content);
    visit(ast.module?.content);
  } else {
    const source = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) record(node.text, node.getStart(source));
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return violations;
}

test("已迁移工作区入口不可硬编码中文", () => {
  const violations = migrated.flatMap(file =>
    hardcodedChinese(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")),
  );
  expect(violations).toEqual([]);
});

test("已迁移 AI 抽屉不可硬编码中文", () => {
  const violations = migratedAi.flatMap(file =>
    hardcodedChinese(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")),
  );
  expect(violations).toEqual([]);
});

test("门禁识别模板文本、属性、插值和脚本字符串，但允许中文注释", () => {
  const svelte = [
    '<script lang="ts">const title = "标题"; // 中文注释</script>',
    '<!-- 中文注释 -->',
    '<p aria-label="可访问标签">工作区{`角色：${title}`}</p>',
  ].join("\n");
  expect(hardcodedChinese("example.svelte", svelte)).toEqual([
    "example.svelte:3: 可访问标签",
    "example.svelte:3: 工作区",
    "example.svelte:3: 角色：",
    "example.svelte:1: 标题",
  ]);
  expect(hardcodedChinese("example.ts", '// 中文注释\nconst title = "标题";')).toEqual(["example.ts:2: 标题"]);
});

test("试用预览按本地时间展示、数值、标点和规则；英文格式化但不改动业务数据", () => {
  const start = "2026-12-04T00:00:00Z";
  const end = "2026-12-11T00:00:00Z";
  const zh = trialFormat("zh");
  const en = trialFormat("en");
  expect(workspaceZh.trialWindow(zh.datetime(start), zh.datetime(end))).toBe(
    `七天，预计开始 ${zh.datetime(start)}，结束 ${zh.datetime(end)}。实际边界以服务端启动回执为准。`,
  );
  expect(zh.list([zh.number(1000), zh.number(24)])).toBe("1000、24");
  expect(en.datetime(start)).not.toContain("T00:");
  expect(zh.datetime(start)).not.toContain("T00:");
  expect(en.list([en.number(1000), en.number(24)])).toBe("1,000 and 24");
  expect(trialExclusion("自动充值和自动转付费", workspaceEn)).toBe("automatic top-ups and automatic conversion to a paid plan");
  expect(trialExclusion("其他条款", workspaceEn)).toBe("其他条款");
  expect(trialExpiryNotice(workspaceZh.expiryNotice, workspaceEn)).toBe(workspaceEn.expiryNotice);
  const legacyExpiry = "到期直接进入保留模式，自己的成果保留；全文与追问按当前权限重新核验。";
  expect(trialExpiryNotice(legacyExpiry, workspaceZh)).toBe(workspaceZh.expiryNotice);
  expect(trialExpiryNotice(legacyExpiry, workspaceEn)).toContain("read-only");
  expect(trialExpiryNotice("其他说明", workspaceZh)).toBe("其他说明");
});

test("试用后明确另购 Hosted Team，不宣传旧资源档或未承诺的能力", () => {
  for (const [language, copy] of [["zh", workspaceZh], ["en", workspaceEn]] as const) {
    const quota = quotaMessages[language];
    const expiry = copy.trialExpiry(copy.expiryNotice);
    expect(expiry).toContain("Hosted Team");
    expect(expiry).toContain("Hosted Business");
    expect(quota.trialAdmin).toContain("Hosted Team");
    expect(quota.trialExpiry.contactAdmin).toContain("Hosted Team");
    expect([expiry, quota.trialContent("fixture"), quota.trialExpiry.upgrade].join(" "))
      .not.toMatch(/\b(?:Plus|Pro|Max)\b|API\/MCP|批量复制|bulk copying/u);
  }
});

test("英文展示错误码对应说明或通用提示，中文继续显示服务端原文和旧回退", () => {
  const issue = trialStartIssue("trial-slug-conflict", "工作区标识已被占用");
  expect(issueText(issue, "zh", workspaceZh)).toBe("工作区标识已被占用");
  expect(issueText(issue, "en", workspaceEn)).toBe("That workspace slug is already in use. Choose a different slug.");
  const unknown = trialStartIssue("unrecognized", "内部错误详情");
  expect(issueText(unknown, "en", workspaceEn)).toBe("Trial setup did not finish. Retry with the same name and slug.");
  expect(issueText(trialStartIssue("unrecognized"), "zh", workspaceZh)).toBe("试用交付未完成，请使用相同名称与标识重试");
});

test("交付中在中英文中均为进行中提示，等待超时引导使用原请求", () => {
  const issue = trialStartIssue("trial-provisioning", "试用正在交付，请使用原请求查询进度");
  expect(issueText(issue, "zh", workspaceZh)).toBe("正在开通试用…");
  expect(issueText(issue, "en", workspaceEn)).toBe("Setting up your trial…");
  expect(issueText({ key: "trialProgressTimeout" }, "zh", workspaceZh)).toContain("使用原请求重试");
  expect(issueText({ key: "trialProgressTimeout" }, "en", workspaceEn)).toContain("Try again later with the original request");
});

test("自动续跑后仍未完成：中英文都说明内容已保留，并提供「重试」", async () => {
  for (const code of ["workspace-provisioning-conflict", "trial-claim-conflict", "trial-delivery-timeout", "trial-delivery-activation-timeout"]) {
    const issue = trialStartIssue(code, "内部原文");
    expect(issueText(issue, "zh", workspaceZh)).toContain("已填写的内容已保留，请点「重试」");
    expect(issueText(issue, "en", workspaceEn)).toContain("Your details are saved");
  }
  expect([workspaceZh.retryStart, workspaceEn.retryStart]).toEqual(["重试", "Retry"]);
  const source = await Bun.file(new URL("../../components/CreateWorkspaceDialog.svelte", import.meta.url)).text();
  expect(source).toContain("resumed ? copy.retryStart : copy.start");
});

test("试用容量标签、不包含项和到期提醒在中英文中可读", () => {
  const zh = trialFormat("zh");
  const en = trialFormat("en");
  const capacity = [{ label: "实体数据表数", limit: 20 }, { label: "每张实体表字段数", limit: 50 }, { label: "每张实体表记录数", limit: 10000 }];
  expect(workspaceZh.trialCapacity(zh.list(capacity.map(c => workspaceZh.trialCapacityItem(trialCapacityLabel(c.label, workspaceZh), zh.number(c.limit))))))
    .toBe("容量：实体数据表数 20、每张实体表字段数 50、每张实体表记录数 10000");
  expect(workspaceEn.trialCapacity(en.list(capacity.map(c => workspaceEn.trialCapacityItem(trialCapacityLabel(c.label, workspaceEn), en.number(c.limit))))))
    .toBe("Capacity: up to 20 entity tables, 50 fields per entity table, and 10,000 records per entity table");
  expect(trialCapacityLabel("自建数据表", workspaceEn)).toBe("自建数据表");

  const excludes = [...Object.values(workspaceZh.exclusions), workspaceZh.legacyTrialExclusion];
  expect(trialExclusion(workspaceZh.legacyTrialExclusion, workspaceZh)).toBeNull();
  expect(trialExclusion(workspaceZh.legacyTrialExclusion, workspaceEn)).toBeNull();
  expect(workspaceZh.trialExclusions(zh.clauses(excludes.map(value => trialExclusion(value, workspaceZh)).filter(value => value !== null))))
    .toBe("不包含：专业模块、自动充值和自动转付费");
  expect(workspaceEn.trialExclusions(en.clauses(excludes.map(value => trialExclusion(value, workspaceEn)).filter(value => value !== null))))
    .toBe("Not included: specialty modules; automatic top-ups and automatic conversion to a paid plan");

  expect(workspaceZh.trialReminders(zh.list(["72", "24"])) + workspaceZh.trialSemanticSearch)
    .toBe("到期前提醒：72、24 小时。语义检索销售范围需另行获批。");
  expect(workspaceEn.trialReminders(en.list([72, 24].map(en.number)))).toBe("We’ll send reminders 72 and 24 hours before the trial ends.");
  expect(workspaceEn.trialReminders(en.list([24].map(en.number)))).not.toContain("semantic");
});

test("首次提交试用不显示“正在恢复原请求”，只在恢复未完成的请求时显示", async () => {
  const source = await Bun.file(new URL("../../components/CreateWorkspaceDialog.svelte", import.meta.url)).text();
  expect(source).toContain("let resumed = $state(savedRequest !== null);");
  expect(source).toContain("{#if resumed}<p>{copy.restoredRequest}</p>{/if}");
  expect(source).not.toContain("{#if requestLocked}<p>{copy.restoredRequest}</p>{/if}");
  expect(source).toContain("resumed = requestLocked && pendingEnter === null;");
  expect(source).toContain("<p>{copy.trialSemanticSearch}</p>");
});
