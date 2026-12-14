import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { hardcodedChinese, hardcodedChineseInWebFiles } from "../../../test-utils/hardcoded-chinese";

function runtimeFiles(directory: URL, prefix: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return runtimeFiles(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`);
    if (!entry.isFile() || /(?:\.zh\.ts|\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?)$/u.test(entry.name)) return [];
    return /\.(?:[cm]?[jt]sx?|svelte)$/u.test(entry.name) ? [`${prefix}${entry.name}`] : [];
  });
}

test("国际化区域的运行时代码不可硬编码中文", () => {
  const src = new URL("../../", import.meta.url);
  const directories = ["lib/i18n", "features/editor", "features/dashboard", "features/meeting", "features/case"];
  const files = [
    ...directories.flatMap(directory => runtimeFiles(new URL(`${directory}/`, src), `${directory}/`)),
    "App.svelte",
    "main.ts",
    "lib/browser-title.ts",
    "lib/components/ui/select/select-menu.svelte",
    "screens/WorkspaceScreen.svelte",
    "screens/AdminConsoleScreen.svelte",
    "screens/BillingQuotaScreen.svelte",
    "screens/PublicAnnouncementsScreen.svelte",
    "screens/PlaceholderScreen.svelte",
    "screens/EditorScreen.svelte",
    "screens/ContentEntryScreen.svelte",
    "screens/ContentReaderScreen.svelte",
    "screens/DeliveryPullAgentCard.svelte",
    "screens/DeliveryUpgradeCard.svelte",
    "screens/DeliveryWizardScreen.svelte",
    "screens/DiscoverScreen.svelte",
    "screens/UpgradeProbeScreen.svelte",
    "screens/BillingClaimScreen.svelte",
    "screens/ClaimsPortalScreen.svelte",
    "screens/OfficeScreen.svelte",
    "screens/TemplatesScreen.svelte",
    "components/CreateWorkspaceDialog.svelte",
    "components/ActivityPanel.svelte",
    "components/AiDrawer.svelte",
    "components/BankruptcyCasePanel.svelte",
    "components/ClaimsImportDialog.svelte",
    "components/ClaimsInterestDialog.svelte",
    "components/ClaimsPortalCasePanel.svelte",
    "components/ClaimsReconcileDialog.svelte",
    "components/ClaimsTokenDialog.svelte",
    "components/CreditorAnnouncementArticle.svelte",
    "components/CreditorAnnouncementsDialog.svelte",
    "components/CreditorCaseProgressCard.svelte",
    "components/CsvImportDialog.svelte",
    "components/DashboardDraftCard.svelte",
    "components/DatePicker.svelte",
    "components/DistributionExecutionPanel.svelte",
    "components/EstateAssetsPanel.svelte",
    "components/InviteMemberDialog.svelte",
    "components/JijiAssistant.svelte",
    "components/JijiSupportWidget.svelte",
    "components/OfficeDdlCard.svelte",
    "components/OfficeOnboardingPanel.svelte",
    "components/PublicTurnstile.svelte",
    "components/RecordPicker.svelte",
    "components/ReferenceCard.svelte",
    "components/ReorgExecutionPanel.svelte",
    "components/ResearchPanel.svelte",
    "components/RiskNotificationInbox.svelte",
    "components/RowPatchCard.svelte",
    "components/TemplateCheckRulesDialog.svelte",
    "components/WorkspaceLanguagePicker.svelte",
    "components/XlsxImportDialog.svelte",
    "components/quota/QuotaOverview.svelte",
    "components/quota/TranscriptionUsage.svelte",
    "lib/activity-panel.ts",
    "lib/ai-drawer.ts",
    "lib/case-workflow.ts",
    "lib/dashboard-data.ts",
    "lib/dashboard-query.ts",
    "lib/delivery/wizard.ts",
    "lib/discover.ts",
    "lib/invite-member.ts",
    "lib/meeting/meeting-note-recorder.ts",
    "lib/meeting/meeting-notes.ts",
    "lib/meeting/roster-polls.ts",
    "lib/meeting/transcript-socket.ts",
    "lib/meeting/transcript-text.ts",
    "lib/office-data.ts",
    "lib/quota/presentation.ts",
    "lib/workbooks.ts",
  ];
  expect(files).toContain("features/editor/lib/editor-ui.svelte.ts");
  expect(files).toContain("features/dashboard/widgets/KpiWidget.svelte");
  expect(files).toContain("features/meeting/MeetingNotes.svelte");
  expect(files).toContain("features/case/CaseWorkbenchScreen.svelte");
  expect(files).toContain("lib/i18n/errors.en.ts");
  expect(files).not.toContain("lib/i18n/errors.zh.ts");
  expect(files).not.toContain("lib/i18n/errors.test.ts");
  expect(hardcodedChineseInWebFiles(files)).toEqual([]);
});

test("外部聚合看板及管理界面使用中英文词典", () => {
  const files = runtimeFiles(new URL("../../features/observer/", import.meta.url), "features/observer/");
  expect(files).toContain("features/observer/ObserverDashboardScreen.svelte");
  expect(files).toContain("features/observer/ObserverManagementPanel.svelte");
  expect(hardcodedChineseInWebFiles(files)).toEqual([]);
});

test("共享门禁识别运行时代码和 Svelte 模板字符串，不检查注释", () => {
  expect(hardcodedChinese("copy.en.ts", '// 中文注释\nexport const title = `中文标题`;')).toEqual([
    "copy.en.ts:2: 中文标题",
  ]);
  expect(hardcodedChinese("Screen.svelte", '<!-- 中文注释 --><p aria-label="标签">标题</p>')).toEqual([
    "Screen.svelte:1: 标签",
    "Screen.svelte:1: 标题",
  ]);
  expect(hardcodedChinese("empty.ts", "// 中文注释")).toEqual([]);
  expect(hardcodedChinese("Screen.svelte", '<style>.hero::before{content:"门户"}</style>')).toEqual([
    'Screen.svelte:1: "门户"',
  ]);
});
