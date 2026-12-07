import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { get } from "svelte/store";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { officeActivityTitle, officeCatalog, officeGeneratedText, officeNotificationBody, officeNotificationTitle, officeTaskResult } from "../lib/i18n/office";
import { officeEn } from "../lib/i18n/office.en";
import { selectLocale } from "../lib/i18n/locale";
import { parseCsvImport } from "../lib/csv-import";
import { normalizeNotification, normalizeTask } from "../lib/office-data";
import { hardcodedChineseInWebFiles } from "../../test-utils/hardcoded-chinese";

Bun.plugin({
  name: "office-component-test",
  setup(build) {
    build.onLoad({ filter: /\/(?:OfficeScreen|OfficeOnboardingPanel|OfficeDdlCard|RiskNotificationInbox|CsvImportDialog|XlsxImportDialog)\.svelte$/u }, ({ path }) => ({
      contents: compile(readFileSync(path, "utf8"), { generate: "server", filename: path }).js.code
        .replace(/import \{([^}]+)\} from "@lucide\/svelte";/u, (_, names: string) =>
          names.split(",").map((name) => name.trim()).filter(Boolean).map((name) => `const ${name} = () => {};`).join("\n"))
        .replace(/import \{ isWorkspaceAdmin \} from "[^"]+permissions\.svelte";/u, "const isWorkspaceAdmin = () => false;")
        .replace(/import \{ canWriteSharedStructure \} from "[^"]+permissions\.svelte";/u, "const canWriteSharedStructure = () => false;")
        .replace(/import \{ isWorkspaceWriteLocked \} from "[^"]+workspace-store\.svelte";/u, "const isWorkspaceWriteLocked = () => false;")
        .replace(/import \{ workbooksStore \} from "[^"]+workbooks\.svelte";/u, "const workbooksStore = {};"),
      loader: "js",
    }));
  },
});

test("英文 locale 渲染真实办公室页面时不包含 CJK 字符", async () => {
  const { default: OfficeScreen } = await import("./OfficeScreen.svelte");
  const unsubscribe = officeCatalog.subscribe(() => undefined);
  try {
    selectLocale("en");
    await new Promise<void>((resolve) => {
      const stop = officeCatalog.subscribe(({ language }) => {
        if (language === "en") queueMicrotask(() => { stop(); resolve(); });
      });
    });
    expect(get(officeCatalog).language).toBe("en");
    const { body } = render(OfficeScreen, { props: { slug: "fixture" } });
    expect(body).toContain('lang="en-US"');
    expect(body).toContain("Office</h2>");
    expect(body).toContain("Connecting to the office");
    expect(body).not.toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u);
  } finally {
    unsubscribe();
    selectLocale("zh");
  }
});

test("办公室已加载的分支不含硬编码中文；活动标题翻译状态但保留业务内容", () => {
  expect(hardcodedChineseInWebFiles([
    "screens/OfficeScreen.svelte",
    "components/OfficeOnboardingPanel.svelte",
    "components/OfficeDdlCard.svelte",
    "components/RiskNotificationInbox.svelte",
    "components/CsvImportDialog.svelte",
    "components/XlsxImportDialog.svelte",
  ])).toEqual([]);
  expect(officeActivityTitle({
    kind: "task", status: "in_progress", title: "整理债权", detail: "整理债权",
    id: "office_task:fixture", at: "", sortKey: "office_task:fixture", taskId: "office_task:fixture",
  }, officeEn)).toBe("Task — In progress: 整理债权");
});

test("花名册姓名可以换行，角色徽标不收缩也不截断", () => {
  const source = readFileSync(new URL("./OfficeScreen.svelte", import.meta.url), "utf8");
  const role = source.match(/\.role\s*\{([^}]+)\}/u)?.[1] ?? "";
  expect(role).toContain("flex-shrink: 0;");
  expect(role).toContain("white-space: nowrap;");
  expect(role).not.toContain("ellipsis");
  expect(source).toMatch(/\.employee-main strong\s*\{[^}]*overflow-wrap: anywhere;/u);
});

test("办公室任务用结构化结果展示状态，用户写的摘要仍按原文显示", () => {
  const blocked = normalizeTask({ status: "done", result: { rejected: ["delegation:内部诊断"] } });
  expect(officeTaskResult(blocked, officeEn)).toBe(officeEn.taskResult.rejected);
  const authored = normalizeTask({ status: "done", result: { summary: "用户报告原文", count: 42 } });
  expect(officeTaskResult(authored, officeEn)).toBe("用户报告原文");
});

test("持久化的办公室进度及风险标题和导入默认名称跟随英文", () => {
  expect(officeGeneratedText("office_message:pm_accept_fixture", "已承接任务「整理债权」，完成条件：交付结果报告。", officeEn))
    .toBe("Accepted task “整理债权”.");
  expect(officeGeneratedText("office_task:sub_fixture", "承接子任务：整理债权", officeEn))
    .toBe("Take on the subtask: 整理债权");
  expect(officeNotificationBody(normalizeNotification({
    purpose: "office-request", payload: { ddl_intent: "office_ddl_intent:ddl_fixture" },
    body: "分析 claims 需要补充结构\n预期影响：仅新增结构，不删除或改写已有数据",
  }), officeEn)).toBe("Analysis of claims requires additional schema. — Expected impact: Adds schema without deleting or rewriting existing data.");
  expect(officeNotificationTitle({ riskType: "missing-material", title: "材料缺失：未命名材料" }, officeEn))
    .toBe("Missing material: Unnamed material");
  const parsed = parseCsvImport("名称,\nExample,1", ".csv", officeEn.importNaming);
  expect(parsed.workbookName).toBe("Imported workbook");
  expect(parsed.fields.map((field) => field.label)).toEqual(["名称", "Field 2"]);
});
