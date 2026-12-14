import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { editorZh } from "../../lib/i18n/editor.zh";
import { homeZh } from "../../lib/i18n/home.zh";
import { templateCheckRulesZh } from "../../lib/i18n/template-check-rules.zh";

const root = new URL("./", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");

describe("全范围数据体检界面", () => {
  test("工具栏可启动体检，界面区分进度、问题、取消、待重检和完整无问题", async () => {
    const [toolbar, dialog, screen] = await Promise.all([
      read("EditorToolbar.svelte"),
      read("modals/DataCheckDialog.svelte"),
      read("../../screens/EditorScreen.svelte"),
    ]);
    expect(toolbar).toContain("copy.dataCheck");
    expect(editorZh.dataCheck).toBe("数据体检");
    expect(toolbar).toContain("showDataCheck = true");
    expect(screen).toContain("<DataCheckDialog />");
    expect(dialog).toContain("copy.fullDataCheckHint");
    expect(editorZh.fullDataCheckHint).toContain("不受当前 500 条视图窗口限制");
    expect(dialog).toContain("copy.cancelCheck");
    expect(editorZh.cancelCheck).toBe("取消检查");
    expect(dialog).toContain("copy.scanStale");
    expect(editorZh.scanStale).toContain("结果待重检");
    expect(dialog).toContain("copy.noIssues");
    expect(editorZh.noIssues).toContain("完整扫描范围内未发现问题");
    expect(dialog).toContain("copy.locateRecord");
    expect(editorZh.locateRecord).toBe("定位记录");
    expect(dialog).toContain("copy.possibleDuplicate");
    expect(editorZh.possibleDuplicate).toBe("重复候选");
    expect(dialog).toContain("copy.unverifiedReference");
    expect(editorZh.unverifiedReference).toBe("引用无法核验");
    expect(dialog).toContain("copy.fieldConsistency");
    expect(editorZh.fieldConsistency).toBe("字段一致性");
    expect(dialog).toContain("copy.previewFieldDiff");
    expect(editorZh.previewFieldDiff).toBe("预览字段差异");
    expect(dialog).toContain("copy.confirmCorrection");
    expect(editorZh.confirmCorrection).toBe("确认修正并提交复核");
    expect(dialog).toContain("copy.notApplicableReason");
    expect(editorZh.notApplicableReason).toBe("不适用理由");
    expect(dialog).toContain("copy.resolveHint");
    expect(editorZh.resolveHint).toContain("重新核对");
    expect(dialog).toContain("copy.createAssignment");
    expect(editorZh.createAssignment).toBe("创建真人派单");
    expect(dialog).toContain("copy.submitForReview");
    expect(editorZh.submitForReview).toBe("提交待复核");
    expect(dialog).toContain("copy.sendBack");
    expect(editorZh.sendBack).toBe("退回处理");
    expect(dialog).toContain("copy.approveReview");
    expect(editorZh.approveReview).toBe("复核通过");
  });

  test("模板页为管理员提供三类受限规则配置入口", async () => {
    const [templates, rulesDialog] = await Promise.all([
      read("../../screens/TemplatesScreen.svelte"),
      read("../../components/TemplateCheckRulesDialog.svelte"),
    ]);
    expect(rulesDialog).toContain('role="dialog" aria-modal="true" aria-labelledby="template-rules-title"');
    expect(rulesDialog).toContain('id="template-rules-title"');
    expect(rulesDialog).toContain('bind:value={source}');
    expect(templates).toContain("copy.configureRules");
    expect(homeZh.templates.configureRules).toBe("配置数据检查规则");
    expect(templates).toContain("canWriteSharedStructure");
    for (const field of ["duplicateHint", "referenceHint", "consistencyHint", "rulesHint"]) {
      expect(rulesDialog).toContain(`{ruleCopy.${field}}`);
    }
    expect(templateCheckRulesZh.rulesHint).toContain("不执行脚本或查询");
  });
});
