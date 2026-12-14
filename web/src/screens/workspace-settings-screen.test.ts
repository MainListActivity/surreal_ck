import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkoutNotice, checkoutVerificationPilot, settingsCheckoutError } from "../lib/i18n/settings";
import { settingsEn } from "../lib/i18n/settings.en";
import { settingsZh } from "../lib/i18n/settings.zh";
import { shellZh } from "../lib/i18n/shell.zh";

function readScreen(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
}

function readComponent(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../components/${name}`, import.meta.url)), "utf8");
}

test("试点入口限合成账号，不能按邮箱后缀子串误判", () => {
  expect(checkoutVerificationPilot("qa-example@qa.maplayer.top")).toBe(true);
  expect(checkoutVerificationPilot("qa-example@qa.maplayer.top.example")).toBe(false);
  expect(checkoutVerificationPilot("customer@example.org")).toBe(false);
  expect(checkoutVerificationPilot()).toBe(false);
});

test("结账 403 区分邮箱未验证与令牌缺少声明，并使用当前语言", () => {
  const unverified = { error: { code: "paddle-checkout-email-unverified" } };
  const missing = { error: { ...unverified.error, details: { reason: "email_verified_claim_missing" } } };

  const issue = settingsCheckoutError(403, unverified);
  expect(checkoutNotice(issue, settingsZh)).toEqual({ message: "结账前需要验证登录邮箱。邮箱验证即将开放，请联系支持。" });
  expect(checkoutNotice(issue, settingsEn)).toEqual({ message: "You need to verify your email before checkout. Email verification is coming soon. Please contact support." });
  for (const copy of [settingsZh, settingsEn]) {
    expect(checkoutNotice(issue, copy, true)).toEqual({
      message: copy.workspace.checkoutEmailUnverified, action: copy.workspace.checkoutEmailAction,
    });
    for (const live of [false, true]) {
      expect(checkoutNotice(settingsCheckoutError(403, missing), copy, live)).toEqual({ message: copy.workspace.checkoutEmailClaimMissing });
      expect(checkoutNotice(settingsCheckoutError(409, unverified), copy, live)).toEqual({ message: copy.workspace.checkoutUnavailable });
      expect(checkoutNotice(settingsCheckoutError(403, { error: { message: "assignment conflict" } }), copy, live)).toEqual({ message: "assignment conflict" });
      expect(checkoutNotice(settingsCheckoutError(500, null), copy, live)).toEqual({ message: copy.workspace.checkoutUnavailable });
    }
  }
  const screen = readScreen("WorkspaceSettingsScreen.svelte");
  expect(screen).toContain("checkoutError = settingsCheckoutError(response.status, body)");
  expect(screen).toContain("await renewSession({ force: true })");
  for (const code of ["forbidden", "workspace-admin-required"]) {
    expect(settingsCheckoutError(403, { error: { code } }).kind).not.toBe("unverified");
  }
});

describe("WS-01 工作区设置页接入", () => {
  test("admin page 渲染工作区设置页，settings page 仍保留个人设置", () => {
    const workspace = readScreen("WorkspaceScreen.svelte");

    for (const [page, screen] of [["admin", "WorkspaceSettingsScreen"], ["settings", "ProfileScreen"]]) {
      const branch = workspace.split(`{:else if page === "${page}"}`)[1]?.split("{:else if")[0];
      expect(branch).toContain(`import("./${screen}.svelte")`);
      expect(branch).toContain(`<${screen} />`);
    }
    expect(workspace).not.toContain("工作区设置待迁移");
  });

  test("侧栏工作区设置入口只在管理员条件下显示", () => {
    const sideNav = readComponent("SideNav.svelte");

    expect(sideNav).toMatch(
      /\{#if canOpenAdminConsole\}\s*<button[\s\S]*class:active=\{page === "admin"\}[\s\S]*\{copy\.workspaceSettings\}[\s\S]*<\/button>\s*\{\/if\}/,
    );
    expect(shellZh.workspaceSettings).toBe("工作区设置");
  });
});

describe("WS-03 工作区基本信息区块", () => {
  test("设置页展示工作区 name / slug / role，并把改名成功回写 workspace-store", () => {
    const settings = readScreen("WorkspaceSettingsScreen.svelte");

    expect(settings).toMatch(/import \{ renameWorkspace \} from "\.\.\/lib\/workspace-meta-data";/);
    expect(settings).toMatch(/setCurrentWorkspaceName/);
    expect(settings).toContain("aria-label={copy.workspace.basics}");
    expect(settings).toContain("{copy.displayName}");
    expect(settings).toContain("Slug");
    expect(settings).toContain("{copy.workspace.currentRole}");
    expect([settingsZh.workspace.basics, settingsZh.displayName, settingsZh.workspace.currentRole]).toEqual(["基本信息", "显示名称", "当前角色"]);
    expect(settings).toMatch(/const result = await renameWorkspace\(workspaceSlug, workspaceNameDraft\);/);
    expect(settings).toMatch(/syncedWorkspaceName = result\.name;/);
    expect(settings).toMatch(/setCurrentWorkspaceName\(result\.name\);/);
  });

  test("基本信息保存入口只对管理员开放，空名或未改动不可保存", () => {
    const settings = readScreen("WorkspaceSettingsScreen.svelte");

    expect(settings).toMatch(/const canSaveWorkspaceName = \$derived\([\s\S]*trimmedWorkspaceName\.length > 0[\s\S]*workspaceNameDirty/);
    expect(settings).toMatch(/\{#if canManage\}\s*<button[\s\S]*type="submit"[\s\S]*disabled=\{!canSaveWorkspaceName\}[\s\S]*copy\.save[\s\S]*<\/button>\s*\{\/if\}/);
  });
});

describe("运营摘要主动共享", () => {
  test("管理员先预览白名单字段，再明确共享或撤回", () => {
    const settings = readScreen("WorkspaceSettingsScreen.svelte");

    expect(settings).toContain("aria-label={copy.workspace.summaryTitle}");
    for (const key of ["summaryHint", "share", "withdraw", "contract", "issueResolution", "imports", "definitions"]) {
      expect(settings).toContain(`copy.workspace.${key}`);
    }
    expect(settings).toContain("labels.unknown");
    const zh = settingsZh.workspace;
    expect(zh.summaryTitle).toBe("运营摘要共享");
    expect(zh.summaryHint).toContain("不会共享文件名、记录、正文、材料或成员邮箱");
    expect([zh.share, zh.withdraw, zh.contract]).toEqual(["确认共享", "撤回共享", "契约 v2"]);
    expect(zh.metric.unknown).toBe("未知（缺少可靠证据）");
    expect(zh.issueResolution).toBe("固定运行问题解决率");
    expect(zh.imports).toContain("结果待核实");
    expect(zh.definitions).toBe("逐指标口径与来源");
    expect(settings).toContain("copy.workspace.metrics.checks");
    expect(zh.metrics.checks).toContain("完成数与失败数");
    expect(settings).toMatch(/\{#if canManage\}[\s\S]*aria-label=\{copy\.workspace\.summaryTitle\}/);
  });
});
