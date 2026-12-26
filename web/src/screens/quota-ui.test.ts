import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shellZh } from "../lib/i18n/shell.zh";
import { quotaZh } from "../lib/i18n/quota.zh";

function source(relative: string): string {
  return readFileSync(
    fileURLToPath(new URL(relative, import.meta.url)),
    "utf8",
  );
}

describe("SCK-NQ-08 quota UI wiring", () => {
  test("workspace settings renders the role-shaped native quota summary", () => {
    const settings = source("./WorkspaceSettingsScreen.svelte");
    const quota = source("../components/quota/QuotaOverview.svelte");
    expect(settings).toContain(
      'import QuotaOverview from "../components/quota/QuotaOverview.svelte";',
    );
    expect(settings).toContain("<QuotaOverview slug={workspaceSlug} />");
    expect(quota).toContain('view?.view === "workspace_admin"');
    expect(quota).toContain('view?.view === "operator"');
    expect(quota).toContain('view?.view === "participant"');
    expect(quota).toContain("copy.unknownHint");
    expect(quotaZh.unknownHint).toContain("未知值不会显示为 0");
    expect(quota).toContain("pendingChange");
    expect(quota).toContain("customerQuotaHighlights(detailed?.resources ?? [])");
    expect(quota).toContain("copy.customerQuotaNote");
    expect(quota).toContain("copy.customerQuotaPartial");
    expect(quota).toContain("copy.customerQuotaLabels[resource.key]");
    expect(quota).not.toContain("resource.selector");
    expect(quota).not.toContain("detailed.resources.length");
  });

  test("legacy operations route is a migration hint and customer web does not import the operations component", () => {
    const app = source("../App.svelte");
    expect(app).toContain('route.kind === "ops"');
    expect(app).toContain("shellCopy.pages.ops");
    expect(shellZh.pages.ops).toBe("运营控制台已迁移");
    expect(app).toContain('href="/ops/"');
    expect(app).not.toContain("QuotaOperationsScreen");
    expect(app).not.toContain("submitQuotaIntent");
  });

  test("billing aggregate and in-app notifications have dedicated entry points", () => {
    const app = source("../App.svelte");
    const billing = source("./BillingQuotaScreen.svelte");
    const navigation = source("../components/SideNav.svelte");
    expect(app).toContain('route.kind === "billing-quota"');
    expect(billing).toContain("copy.intro");
    expect(quotaZh.account.intro).toContain("不会泄露物理表名或逐表记录数");
    expect(billing).toContain("grace_until");
    expect(billing).toContain("cancel_at");
    expect(navigation).toContain("<QuotaNotificationMenu");
  });

  test("SCK-LCA-08 customer confirmation surface shows entitlement effective window", () => {
    const quota = source("../components/quota/QuotaOverview.svelte");
    expect(quota).toContain("{#if productCopy.contentDetail}<p>{productCopy.contentDetail}</p>{/if}");
    expect(quotaZh.from("2026-12-05")).toBe("生效 2026-12-05");
    expect(quotaZh.until("2026-12-05")).toBe("到期 2026-12-05");
    expect(quota).toContain("pendingChange");
  });
});
