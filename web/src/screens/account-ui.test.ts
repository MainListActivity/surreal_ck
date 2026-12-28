import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { workspaceZh } from "../lib/i18n/workspace.zh";
import { homeZh } from "../lib/i18n/home.zh";
import { settingsZh } from "../lib/i18n/settings.zh";
import { shellZh } from "../lib/i18n/shell.zh";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

describe("吉吉首页与个人设置账号操作", () => {
  test("JJI-021 首页、个人设置和无工作区页均挂载有退出和切换入口的账号操作组件", () => {
    for (const path of ["./HomeScreen.svelte", "./ProfileScreen.svelte", "./NoWorkspaceScreen.svelte"]) {
      expect(source(path)).toMatch(/<AccountActions\s*\/>/);
    }

    const actions = source("../components/AccountActions.svelte");
    expect(actions).toMatch(/onclick=\{.*switchAccount.*\}[\s\S]*?\{copy\.switchAccount\}/);
    expect(workspaceZh.switchAccount).toBe("切换账号");
    expect(actions).toMatch(/onclick=\{.*logout.*\}[\s\S]*?\{copy\.logout\}/);
    expect(workspaceZh.logout).toBe("退出登录");
    const login = source("../routes/auth/login.svelte");
    expect(login).toContain("{copy.signedOut}");
    expect(shellZh.signedOut).toBe("已退出登录");
    expect(login).toContain("await switchAccount()");
    expect(login).not.toContain("createAccountSwitchUrl()");
    expect(login).not.toContain('setAttribute("credentialless", "")');
    expect(login).toContain("{copy.privateWindowHint}");
    expect(shellZh.privateWindowHint).toBe("在新的无痕窗口打开此链接，登录另一个账号。");
  });

  test("JJI-022 首页与侧栏共用显示名，个人设置的邮箱只读，保存会更新公共状态", () => {
    expect(source("./HomeScreen.svelte")).toContain("currentUserDisplayName(currentUser, copy.you)");
    expect(homeZh.you).toBe("你");
    expect(source("../components/SideNav.svelte")).toContain("currentUserDisplayName(user, copy.self)");
    expect(shellZh.self).toBe("我");

    const profile = source("./ProfileScreen.svelte");
    expect(profile).toContain("deriveDisplayName(");
    expect(profile).toContain("nameDraft = editableDisplayName(next.displayName)");
    expect(profile).toMatch(/\{copy\.email\}<\/span>\s*<div class="readonly-value">\{profile\.email\}<\/div>/);
    expect(settingsZh.email).toBe("邮箱");
    expect(profile).toContain("setCurrentUserDisplayName(result.displayName)");
  });
});
