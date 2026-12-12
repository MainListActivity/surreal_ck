import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homeZh } from "../lib/i18n/home.zh";

function readScreen(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
}

function readComponent(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../components/${name}`, import.meta.url)), "utf8");
}

function readEditorFile(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../features/editor/${name}`, import.meta.url)), "utf8");
}

describe("首次价值04补缺 · 成员邀请产品路径", () => {
  test("JJI-016 首页只给工作区管理员显示邀请入口，普通成员看到权限说明", () => {
    const home = readScreen("HomeScreen.svelte");

    expect(home).not.toContain('import InviteMemberDialog from');
    expect(home).toContain("const canInviteMembers = $derived(isWorkspaceAdmin())");
    expect(home).toMatch(/\{#if canInviteMembers\}\s*<button[^>]*class="invite-btn"/);
    expect(home).toMatch(/class="invite-btn"[^>]*onclick=\{\(\) => \(inviteOpen = true\)\}[^>]*>[\s\S]*?\{copy\.invite\}[\s\S]*?\{:else\}\s*<[^>]*>\{copy\.inviteAdminOnly\}/);
    expect([homeZh.invite, homeZh.inviteAdminOnly]).toEqual(["邀请协作者", "仅工作区管理员可邀请协作者"]);
    const invite = home.split("{#if inviteOpen}")[1]?.split("{/if}")[0];
    expect(invite).toContain('import("../components/InviteMemberDialog.svelte")');
    expect(invite).toContain('<InviteMemberDialog onclose={() => (inviteOpen = false)} />');
    // 邀请按钮不得再绑到工作区切换器
    const inviteBtn = home.match(/<button[^>]*class="invite-btn"[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(inviteBtn).not.toContain("onworkspaceclick");
  });

  test("JJI-016 弹窗的表单受当前角色约束，名单独立显示", () => {
    const dialog = readComponent("InviteMemberDialog.svelte");

    expect(dialog).toContain('from "../lib/invite-member"');
    expect(dialog).toContain("const canInviteMembers = $derived(isWorkspaceAdmin())");
    expect(dialog).toMatch(/\{#if canInviteMembers\}[\s\S]*?<form[\s\S]*?copy\.addMember[\s\S]*?<\/form>[\s\S]*?\{:else\}\s*<[^>]*>\{copy\.adminOnly\}/);
    expect(dialog).toMatch(/\{\/if\}\s*<section class="members"/);
    // 403 等后端拒绝以 role=alert 展示
    expect(dialog).toMatch(/form\.error[\s\S]*?role="alert"/);
    // 成员列表渲染当前成员
    expect(dialog).toContain("form.members as member");
  });
});

describe("首次价值04补缺 · 顶栏权限徽标", () => {
  test("EditorTopbar 用 accessLevel 区分三态，participant 不落「只读」分支", () => {
    const topbar = readEditorFile("EditorTopbar.svelte");

    expect(topbar).toContain("editorAccessLevel");
    // 「只读」只在真正无数据写权限（readonly）时出现
    expect(topbar).toMatch(/accessLevel === "readonly"[\s\S]*?copy\.readOnly/);
    // participant（structure-readonly）显示「结构只读」徽标而非「只读」
    expect(topbar).toContain('accessLevel === "structure-readonly"');
    expect(topbar).toContain("copy.structureReadOnly");
    // 保存态不再被结构权限劫持：「已保存」分支不再用 canWriteSharedStructure 门控
    expect(topbar).not.toMatch(/!canWriteSharedStructure\s*\}?\s*\n?\s*<WifiOff/);
  });
});

describe("首次价值04补缺 · ShareModal 不宣称可分享", () => {
  test("ShareModal 不含占位链接或复制按钮，只说明真实协作路径", () => {
    const modal = readEditorFile("modals/ShareModal.svelte");

    expect(modal).not.toContain("复制链接");
    expect(modal).not.toContain("surreal_ck://workbook");
    expect(modal).toContain("copy.shareDescription");
  });
});
