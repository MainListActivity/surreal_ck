import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "svelte/compiler";
import ts from "typescript";
import { formatWorkbookUpdatedAt, homeGreetingForDate, connectionDotPresentation, workbookCardPresentation } from "../workbook-home";
import { homeIssueText } from "./home";
import { homeEn } from "./home.en";
import { homeZh } from "./home.zh";
import { settingsIssueText, settingsRoleLabel, settingsStageLabel } from "./settings";
import { settingsEn } from "./settings.en";
import { settingsZh } from "./settings.zh";

const migrated = [
  "screens/HomeScreen.svelte",
  "screens/TemplatesScreen.svelte",
  "screens/ProfileScreen.svelte",
  "screens/WorkspaceSettingsScreen.svelte",
  "lib/workbook-home.ts",
  "lib/i18n/home.ts",
  "lib/i18n/settings.ts",
];

const han = /\p{Script=Han}/u;

test("工作区运营摘要阶段按语言显示，未知值安全回落", () => {
  const stages = ["incomplete", "activated", "failed", "unknown", "future"];
  expect(stages.map((stage) => settingsStageLabel(stage, settingsZh))).toEqual(["未完成", "已激活", "失败", "未知", "未知"]);
  expect(stages.map((stage) => settingsStageLabel(stage, settingsEn))).toEqual(["Incomplete", "Activated", "Failed", "Unknown", "Unknown"]);
});

function hardcodedChinese(filename: string, content: string): string[] {
  const violations: string[] = [];
  const record = (value: unknown, offset: number) => {
    if (typeof value === "string" && han.test(value)) {
      violations.push(`${filename}:${content.slice(0, offset).split("\n").length}: ${value.trim()}`);
    }
  };
  if (filename.endsWith(".svelte")) {
    const visit = (node: unknown): void => {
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
    };
    const ast = parse(content, { modern: true });
    visit(ast.fragment);
    visit(ast.instance?.content);
    visit(ast.module?.content);
  } else {
    const source = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) record(node.text, node.getStart(source));
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

function shape(value: unknown): unknown {
  if (typeof value === "function") return "function";
  if (!value || typeof value !== "object") return typeof value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]));
}

test("工作簿列表与常用设置不再硬编码中文文案", () => {
  const violations = migrated.flatMap((file) =>
    hardcodedChinese(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")));
  expect(violations).toEqual([]);
});

test("英文词典与中文词典键结构一致且不含中文", () => {
  expect(shape(homeEn)).toEqual(shape(homeZh));
  expect(shape(settingsEn)).toEqual(shape(settingsZh));
  expect(JSON.stringify(homeEn)).not.toMatch(han);
  expect(JSON.stringify(settingsEn)).not.toMatch(han);
});

test("工作簿更新时间按语言输出相对时间与日期", () => {
  const now = new Date(2026, 11, 4, 15, 0);
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60000).toISOString();
  expect(formatWorkbookUpdatedAt(ago(0), now)).toBe("刚刚");
  expect(formatWorkbookUpdatedAt(ago(1), now, homeEn, "en")).toBe("1 minute ago");
  expect(formatWorkbookUpdatedAt(ago(5), now, homeEn, "en")).toBe("5 minutes ago");
  expect(formatWorkbookUpdatedAt(ago(120), now, homeEn, "en")).toBe("2 hours ago");
  expect(formatWorkbookUpdatedAt(ago(60 * 24 * 3), now, homeEn, "en")).toBe("3 days ago");
  const old = new Date(2026, 0, 15, 9).toISOString();
  expect(formatWorkbookUpdatedAt(old, now, homeEn, "en")).toBe("1/15/2026");
  expect(formatWorkbookUpdatedAt(old, now)).toBe("2026/1/15");
});

test("首页问候、连接状态、计数与空白卡片按语言渲染", () => {
  expect(homeGreetingForDate(new Date(2026, 0, 1, 9), homeEn)).toBe("Good morning");
  expect(homeGreetingForDate(new Date(2026, 0, 1, 20))).toBe("晚上好");
  expect(connectionDotPresentation("open", homeEn).label).toBe("Connected");
  expect(homeEn.database(homeEn.disconnected)).toBe("Database disconnected");
  expect(homeZh.database(homeZh.disconnected)).toBe("数据库已断开");
  expect([homeEn.memberUnit(1), homeEn.memberUnit(3), homeEn.workbookUnit(2)]).toEqual(["member", "members", "workbooks"]);
  expect(workbookCardPresentation(undefined, homeEn).templateLabel).toBe("Custom workbook");
  expect(homeEn.caseSummary(1, 2)).toBe("1 creditor has submitted claims · 2 formal meetings not closed");
});

test("英文界面用本地化兜底替代原始错误，中文保留原有错误详情", () => {
  expect(homeIssueText({ key: "parseFailed", detail: "第 3 行列数不一致" }, "zh", homeZh)).toBe("第 3 行列数不一致");
  expect(homeIssueText({ key: "parseFailed", detail: "第 3 行列数不一致" }, "en", homeEn)).toBe(homeEn.errors.parseFailed);
  expect(homeIssueText({ key: "chooseFile" }, "zh", homeZh)).toBe("请选择 .csv、.xls 或 .xlsx 文件");
  expect(settingsIssueText({ key: "memberWrite", detail: "成员已存在" }, "zh", settingsZh)).toBe("成员已存在");
  expect(settingsIssueText({ key: "memberWrite", detail: "成员已存在" }, "en", settingsEn)).toBe("Couldn’t update members. Try again.");
  expect(settingsIssueText({ key: "emailAsName" }, "zh", settingsZh)).toBe("显示名称不能使用邮箱地址。请输入名称或留空。");
});

test("角色标签按语言渲染，未知角色保留原值", () => {
  expect(settingsRoleLabel("admin", settingsEn)).toBe("Admin");
  expect(settingsRoleLabel("employee", settingsZh)).toBe("虚拟员工");
  expect(settingsRoleLabel("auditor", settingsEn)).toBe("auditor");
  expect(settingsRoleLabel(undefined, settingsEn)).toBe("Unknown");
  expect(settingsEn.workspace.memberCount(1)).toBe("1 member");
  expect(settingsZh.workspace.memberCount(4)).toBe("4 位成员");
});

test("English workspace summary renders all metric definitions from the locale catalog", () => {
  const screen = readFileSync(new URL("../../screens/WorkspaceSettingsScreen.svelte", import.meta.url), "utf8");
  const metrics = Object.entries(settingsEn.workspace.metrics);
  expect(metrics).toHaveLength(10);
  for (const [key, text] of metrics) {
    expect(text).not.toMatch(/\p{Script=Han}/u);
    expect(screen).toContain(`{copy.workspace.metrics.${key}}`);
  }
  expect(screen).not.toMatch(/summaryPreview\.\w+\.\w+\.definition/);
});
