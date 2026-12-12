import { expect, test } from "bun:test";
import { workflowFiles, workflowViolations } from "../../../test-utils/workflow-copy";
import { editorRuntime } from "./editor-runtime";
import { meetingRuntime } from "./meeting-runtime";
import { currentLocale, setPageLocale } from "./locale";
import { spreadsheetImportSizeError } from "../spreadsheet-import-limits";

test("编辑、协作、仪表盘、会议及 AI 文案来自消息目录", () => {
  const files = workflowFiles();
  for (const file of [
    "features/editor/views/FormView.svelte",
    "features/editor/modals/ShareModal.svelte",
    "features/meeting/MeetingScreen.svelte",
    "features/dashboard/DashboardViewBuilder.svelte",
    "components/AiDrawer.svelte",
  ]) {
    expect(files).toContain(file);
  }
  expect(files.flatMap((file) => workflowViolations(file))).toEqual([]);
});

test("识别文本、读屏标签、插值、错误和 UI 属性，忽略注释、日志、数据绑定与按键", () => {
  const hits = workflowViolations(
    "Example.svelte",
    `
    <script lang="ts">
      // 中文注释
      console.error("Diagnostic message");
      const props = { label: "save" };
      if (key === "Escape") throw new Error("Try again");
    </script>
    <button aria-label="Close panel" title={active ? "打开" : "Open"}>Publish</button>
    <p>{record.name}</p>
  `,
  );
  expect(hits.map((hit) => hit.text).sort()).toEqual(
    ["save", "Try again", "Close panel", "打开", "Open", "Publish"].sort(),
  );
});

test("当前语言在调用时生效，显式指定的导入语言优先，用户字段名不变", () => {
  const initial = currentLocale.current;
  try {
    setPageLocale("en");
    expect(editorRuntime().missingField("项目")).toBe("Field not found: 项目");
    expect(meetingRuntime().expiredSession).toContain("expired");
    expect(spreadsheetImportSizeError(123, "zh").message).toContain("导入上限");
    setPageLocale("zh");
    expect(editorRuntime().missingField("Name")).toBe("字段不存在: Name");
    expect(meetingRuntime().expiredSession).toContain("已失效");
  } finally {
    setPageLocale(initial);
  }
});
