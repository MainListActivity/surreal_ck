import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { caseWorkflowZh } from "../lib/i18n/case-workflow.zh";
import { homeZh } from "../lib/i18n/home.zh";
import { shellZh } from "../lib/i18n/shell.zh";
import { hardcodedChineseInWebFiles } from "../../test-utils/hardcoded-chinese";

function readScreen(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
}

function readComponent(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../components/${name}`, import.meta.url)), "utf8");
}

function readApp(): string {
  return readFileSync(fileURLToPath(new URL("../App.svelte", import.meta.url)), "utf8");
}

function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\s*\\}`, "m"));
  return match?.[1] ?? "";
}

function expectDeclaration(rule: string, property: string, value: string): void {
  expect(rule.replace(/\s+/g, " ")).toContain(`${property}: ${value}`);
}

describe("HR-01 workspace 首页布局骨架", () => {
  test("动态面板使用本地化文案，标签宽度随文字分配", () => {
    expect(hardcodedChineseInWebFiles(["components/ActivityPanel.svelte"])).toEqual([]);
    const tab = cssRule(readComponent("ActivityPanel.svelte"), ".panel-tab");
    expectDeclaration(tab, "flex", "1 0 auto");
    expect(tab).not.toContain("ellipsis");
  });

  test("WorkspaceScreen 提供 100vh 三栏 shell，且 ActivityPanel 只在 home 页挂载", () => {
    const workspace = readScreen("WorkspaceScreen.svelte");
    const activity = readComponent("ActivityPanel.svelte");

    expect(workspace).toContain('class="workspace-shell"');
    const shell = cssRule(workspace, ".workspace-shell");
    expectDeclaration(shell, "display", "flex");
    expectDeclaration(shell, "height", "100vh");

    expect(workspace).not.toContain("import ActivityPanel from");
    expect(workspace).toMatch(
      /\{#if page === "home"\}\s*<LazyScreen load=\{\(\) => import\("\.\.\/components\/ActivityPanel\.svelte"\)\}>\s*\{#snippet children\(ActivityPanel\)\}\s*<ActivityPanel \{slug\} \{onopenrecord\} onaskai=\{onasknotification\} \/>\s*\{\/snippet\}\s*<\/LazyScreen>\s*\{\/if\}/,
    );
    expect(workspace.match(/<ActivityPanel/g)).toHaveLength(1);

    const panel = cssRule(activity, ".activity-panel");
    expectDeclaration(panel, "width", "280px");
    expectDeclaration(panel, "flex-shrink", "0");
  });

  test("SideNav 是 256px 固定侧栏，导航滚动区与底部用户栏分离", () => {
    const sideNav = readComponent("SideNav.svelte");

    expect(sideNav).toContain('class="sidebar-top"');
    expect(sideNav).toContain('class="sidebar-nav"');
    expect(sideNav).toContain('class="sidebar-footer"');
    expect(sideNav).toContain('class="sidebar-userbar"');

    const aside = cssRule(sideNav, ".side-nav");
    expectDeclaration(aside, "width", "256px");
    expectDeclaration(aside, "flex-shrink", "0");

    const nav = cssRule(sideNav, ".sidebar-nav");
    expectDeclaration(nav, "flex", "1");
    expectDeclaration(nav, "overflow-y", "auto");

    const footer = cssRule(sideNav, ".sidebar-footer");
    expectDeclaration(footer, "flex-shrink", "0");

    const userbar = cssRule(sideNav, ".sidebar-userbar");
    expectDeclaration(userbar, "flex-shrink", "0");
  });

  test("HomeScreen 不再渲染 topbar 搜索或通知残留", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).not.toContain('class="topbar"');
    expect(home).not.toContain('class="search"');
    expect(home).not.toMatch(/\.topbar\s*\{/);
    expect(home).not.toMatch(/\.search(?:\s|:|\.)/);
    expect(home).not.toContain("搜索工作簿");
    expect(home).not.toContain("通知功能待迁移");
    expect(home).toContain('class="content"');
    expect(home).toContain('class="workbook-table"');
  });
});

describe("HR-02 首页搜索状态提升", () => {
  test("SideNav 承载搜索输入，WorkspaceScreen 持有 query 并传给 HomeScreen", () => {
    const sideNav = readComponent("SideNav.svelte");
    const workspace = readScreen("WorkspaceScreen.svelte");
    const home = readScreen("HomeScreen.svelte");

    expect(sideNav).toMatch(/onsearchchange\?:\s*\(q:\s*string\)\s*=>\s*void/);
    expect(sideNav).toContain("placeholder={copy.searchPlaceholder}");
    expect(shellZh.searchPlaceholder).toBe("搜索工作簿...");
    expect(sideNav).toMatch(/oninput=\{handleSearchInput\}/);
    expect(sideNav).toMatch(/onsearchchange\?\.\(value\)/);
    expectDeclaration(cssRule(sideNav, ".sidebar-search"), "width", "100%");

    expect(workspace).toMatch(/let query = \$state\(""\);/);
    expect(workspace).toMatch(/onsearchchange=\{\(q\) => \(query = q\)\}/);
    expect(workspace.match(/\{query\}/g)).toHaveLength(3);

    expect(home).toMatch(/query\?: string/);
    expect(home).not.toMatch(/let query = \$state/);
    expect(home).not.toContain('const query = ""');
    expect(home).toContain("filterHomeWorkbooks(workbooksStore.workbooks");
    expect(home).toContain("{ query, tab, currentUserId, pinnedIds }");
  });
});

describe("HR-05 首页快捷操作与 AI 入口", () => {
  test("HomeScreen 渲染快捷操作卡片，空白工作簿、CSV/XLSX 有入口，债权工具按办案步骤进入", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).toContain('class="quick-actions"');
    expect(home).toContain("copy.blank");
    expect(home).toContain("{copy.fromTemplate}");
    expect(home).toContain("{copy.importFile}");
    expect([homeZh.blank, homeZh.fromTemplate, homeZh.importFile]).toEqual(["空白工作簿", "从模板创建", "导入文件"]);
    expect([caseWorkflowZh.importRoster, caseWorkflowZh.issueLinks]).toEqual(["导入名册", "签发填报链接"]);
    expect(home).toContain('import("../features/case/HomeCaseSteps.svelte")');
    const homeSteps = readFileSync(new URL("../features/case/HomeCaseSteps.svelte", import.meta.url), "utf8");
    expect(homeSteps).toContain("caseWorkflowSteps(caseOverview, undefined, $caseWorkflowCatalog.messages)");
    expect(homeSteps).toContain("caseActionTarget(action)");
    expect(homeSteps).toContain("<CaseWorkflowSteps steps={caseSteps}");
    const workbench = readFileSync(new URL("../features/case/CaseWorkbenchScreen.svelte", import.meta.url), "utf8");
    expect(workbench).toContain('<ClaimsImportDialog layout="page"');
    expect(workbench).toContain('<ClaimsTokenDialog layout="page" onupdated={() => reloadTick++} />');
    expect(home).not.toContain("导入文件功能尚未迁移");
    expect(home).toContain("workbooksStore.createBlank(copy.untitledWorkbook, copy.blankNameColumn)");
    expect(homeZh.untitledWorkbook).toBe("未命名工作簿");
    expect(home).toContain("onopen?.(wb.id)");
    expect(home).toContain("handleImportClick");
    expect(home).toContain('accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"');
    expect(home).toContain("/\\.(?:csv|xls|xlsx)$/iu");
    expect(home).toContain("/\\.(?:xlsx|xls)$/iu");
    expect(home).toContain("parseCsvImport(source, file.name)");
    expect(home).toContain("<CsvImportDialog");
  });

  test("HomeScreen 常驻 AI banner，并通过 onopenaichat 打开 AI 抽屉", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).toMatch(/onopenaichat\?:\s*\(\)\s*=>\s*void/);
    expect(home).toContain('class="ai-banner"');
    expect(home).toContain("{copy.askJiji}");
    expect(home).toContain("{copy.jijiPrompt}");
    expect(homeZh.askJiji).toBe("问问吉吉");
    expect(homeZh.jijiPrompt).toContain("用自然语言查询数据、生成报表、自动整理数据台账");
    expect(home).toContain("onopenaichat?.()");
  });

  test("HomeScreen greeting 显示时段问候、可点击 workspace 名称和连接状态点", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).toContain("homeGreetingForDate(new Date(), copy)");
    expect(home).toContain("getConnectionState()");
    expect(home).toContain("connectionDotPresentation(connectionState, copy)");
    expect(home).toContain('class="workspace-title"');
    expect(home).toContain("onworkspaceclick?.()");
    expect(home).toContain('class={`conn-dot ${connectionDot.tone}`}');
    expect(home).toContain("copy.connectionTitle(connectionDot.label)");
    expect(home).toContain("{copy.database(connectionDot.label)}");
    expect(homeZh.connectionTitle(homeZh.connected)).toBe("SurrealDB 连接状态：已连接");
  });

  test("WorkspaceScreen 和 App 把首页问问吉吉接到现有 AI drawer", () => {
    const workspace = readScreen("WorkspaceScreen.svelte");
    const app = readApp();

    expect(workspace).toMatch(/onopenaichat\?:\s*\(\)\s*=>\s*void/);
    expect(workspace.match(/onopenaichat=\{\(\) => onopenaichat\?\.\(\)\}/g)).toHaveLength(2);
    expect(app).toContain("function openAiDrawer(): void");
    expect(app).toContain("onopenaichat={openAiDrawer}");
  });
});

describe("OIP-10 首页可信指标与真实筛选语义", () => {
  test("HomeScreen 只在成员指标可用时展示真实数量，不保留模拟在线人数或协作者", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).toContain("loadHomeMemberMetric(getSurreal())");
    expect(home).toContain("const metricWorkspace = workspace?.dbName");
    expect(home).toContain('connectionState !== "open"');
    expect(home).toMatch(/\$effect\(\(\) => \{[\s\S]*memberMetric = null;[\s\S]*loadHomeMemberMetric\(getSurreal\(\)\)/);
    expect(home).toMatch(/\{#if memberMetric\}[\s\S]*\{memberMetric\.value\}[\s\S]*\{copy\.memberUnit\(memberMetric\.value\)\}/);
    expect(home).not.toContain("4</strong> 位协作者在线");
    expect(home).not.toContain("协作者在线");
    expect(home).not.toContain("collaboratorsFor");
    expect(home).not.toContain('aria-label="协作者"');
  });

  test("HomeScreen 用真实已固定列表替换未实现的共享筛选", () => {
    const home = readScreen("HomeScreen.svelte");
    const workspace = readScreen("WorkspaceScreen.svelte");

    expect(home).toContain('{ id: "pinned", label: copy.tabs.pinned }');
    expect(homeZh.tabs.pinned).toBe("已固定");
    expect(home).not.toContain("与我共享");
    expect(home).not.toContain('tab === "shared"');
    expect(home).toContain("pinnedIds?: string[]");
    expect(home).toContain("{ query, tab, currentUserId, pinnedIds }");
    expect(workspace.match(/\{pinnedIds\}/g)).toHaveLength(2);
    expect(workspace).toContain("onpin={handlePinWorkbook}");
  });
});
