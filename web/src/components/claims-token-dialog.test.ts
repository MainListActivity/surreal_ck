import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";
import { claimsTokensEn } from "../lib/i18n/claims-tokens.en";
import { claimsTokensZh } from "../lib/i18n/claims-tokens.zh";

describe("ClaimsTokenDialog loading vs empty state & atomic refresh", () => {
  test("compiles cleanly with Svelte 5 and renders distinct loading state", () => {
    const src = readFileSync(new URL("./ClaimsTokenDialog.svelte", import.meta.url), "utf8");
    const out = compile(src, { filename: "ClaimsTokenDialog.svelte", generate: "client" });
    expect(out.js.code.length).toBeGreaterThan(0);

    // Loading copy exists in both locales.
    expect(claimsTokensZh.loadingRoster.length).toBeGreaterThan(0);
    expect(claimsTokensEn.loadingRoster.length).toBeGreaterThan(0);

    // Initial load / workspace change renders .loading instead of .empty, and error does not render .empty.
    expect(src).toContain("let loadingList = $state(false);");
    expect(src).toContain("const isInitialLoading = $derived(");
    expect(src).toContain("!error && roster.length === 0 && (loadingList || !currentDb || loadedForDb !== currentDb)");
    expect(src).toContain('<p class="loading" role="status">{tokenCopy.loadingRoster}</p>');
    expect(src).toContain("{:else if !error}");
    expect(src).toContain('<p class="empty">{tokenCopy.emptyRoster}</p>');
    expect(src).toContain('aria-busy={loadingList || busy}');
  });

  test("loadRoster and loadTokens return values and commit atomically after Promise.all", () => {
    const src = readFileSync(new URL("./ClaimsTokenDialog.svelte", import.meta.url), "utf8");
    expect(src).toContain("async function loadRoster(): Promise<RosterRow[]>");
    expect(src).toContain("async function loadTokens(): Promise<TokenRow[]>");
    expect(src).toContain("const [nextRoster, nextTokens] = await Promise.all([loadRoster(), loadTokens()]);");
    expect(src).toContain("roster = nextRoster;");
    expect(src).toContain("tokens = nextTokens;");
    expect(src).toContain("loadedForDb = targetDb;");
    // Guard against workspace switch leaving stale rows/tokens visible.
    expect(src).toContain("if (loadedForDb && loadedForDb !== db)");
    expect(src).toContain("roster = [];");
    expect(src).toContain("tokens = [];");
    expect(src).toContain("loadedForDb = \"\";");
    expect(src).not.toMatch(/async function loadRoster[\s\S]*?\n\s*roster = \(rows \?\? \[\]\)\.flatMap/);
    expect(src).not.toMatch(/async function loadTokens[\s\S]*?\n\s*tokens = body\.tokens \?\? \[\];/);
  });
});

describe("RosterMeetingRecords 375px voting panel overflow guard", () => {
  test("compiles cleanly and constrains voting-panel width and form controls", () => {
    const src = readFileSync(new URL("../features/meeting/RosterMeetingRecords.svelte", import.meta.url), "utf8");
    const out = compile(src, { filename: "RosterMeetingRecords.svelte", generate: "client" });
    expect(out.js.code.length).toBeGreaterThan(0);

    const styleMatch = src.match(/<style>([\s\S]*?)<\/style>/);
    expect(styleMatch).not.toBeNull();
    const css = styleMatch![1];
    expect(css).toMatch(/\.voting-panel\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(css).toMatch(/\.voting-panel\s*>\s*\*\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(css).toMatch(/\.voting-panel\s+\.actions\s*>\s*label\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(css).toMatch(/\.voting-panel\s+select,\s*\.voting-panel\s+\.actions\s+input\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*box-sizing:\s*border-box;/);
    expect(css).toMatch(/\.voting-panel\s+\.hint\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  });
});

describe("prod-qa ClaimsTokenDialog wait helpers", () => {
  test("claims-portal-full and trial-scope-1220 wait for loading hidden and enabled button, error, or empty", () => {
    for (const file of [
      "../../e2e/prod-qa/items/claims-portal-full.spec.ts",
      "../../e2e/prod-qa/items/trial-scope-1220.spec.ts",
    ]) {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(src).not.toContain('.list .row, .list .empty');
      expect(src).toContain('waitForTokenListSettled');
      expect(src).toContain('.list .row button.primary:not([disabled]), .list .empty, .status.error[role=\'alert\']');
      expect(src).toContain('.list .loading');
      expect(src).toContain('openFilingLinksPanel');
    }
  });
});


test("纸质代录原位登记主档的生产客户端组件可以编译", () => {
  const src = readFileSync(new URL("./PaperClaim.svelte", import.meta.url), "utf8");
  const out = compile(src, { filename: "PaperClaim.svelte", generate: "client" });
  expect(out.warnings).toEqual([]);
});
