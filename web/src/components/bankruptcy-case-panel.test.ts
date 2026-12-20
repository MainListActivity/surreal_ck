import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";

describe("BankruptcyCasePanel collapse & cold-start regression", () => {
  test("expanded=false 时 busy 状态变化不会把已展开的 details.open 强行关回 false", () => {
    const src = readFileSync(new URL("./BankruptcyCasePanel.svelte", import.meta.url), "utf8");
    const out = compile(src, { filename: "BankruptcyCasePanel.svelte", generate: "client" });
    const code = out.js.code;

    // 修复前：$.template_effect 里同时写 details_1.open = expanded() 和 button.disabled = $.get(busy)
    // 用户点击展开后 ontoggle 触发 run(load) -> busy = true -> template_effect 重跑 -> details_1.open 被强行写回 false！
    const effectMatch = code.match(/\$\.template_effect\(\(\) => \{[\s\S]*?\}\);/g) ?? [];
    const badEffect = effectMatch.find(
      (block) => block.includes(".open = expanded()") && block.includes(".disabled = $.get(busy)"),
    );
    expect(badEffect).toBeUndefined();
    expect(src).toContain("isOpen");
    expect(src).toContain("event.currentTarget.open");
  });

  test("HomeScreen 在连接恢复时重新加载模板，加载失败时显示可重试提示", () => {
    const home = readFileSync(new URL("../screens/HomeScreen.svelte", import.meta.url), "utf8");
    expect(home).toContain("workbookTemplatesStore.ensureLoaded()");
    expect(home).toContain("workbookTemplatesStore.error");
    expect(home).toContain("copy.templates.homeLoadFailed");
    expect(home).toContain("workbookTemplatesStore.load({ force: true })");
  });

  test("SideNav 不在加载完成前永久锁死 templatesLoadedFor", () => {
    const sideNav = readFileSync(new URL("./SideNav.svelte", import.meta.url), "utf8");
    expect(sideNav).not.toContain("templatesLoadedFor = db");
    expect(sideNav).toContain("getConnectionState()");
    expect(sideNav).toContain("workbookTemplatesStore.ensureLoaded()");
  });

  test("TemplatesScreen 重复安装前提示确认（不拦死）且失败可重试", () => {
    const templates = readFileSync(new URL("../screens/TemplatesScreen.svelte", import.meta.url), "utf8");
    expect(templates).toContain("countInstalledWorkbooksForTemplate");
    expect(templates).toContain("copy.duplicateConfirm");
    expect(templates).toContain("window.confirm");
    expect(templates).toContain("workbookTemplatesStore.load({ force: true })");
  });
});
