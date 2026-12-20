import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { billingEn } from "../lib/i18n/billing.en";
import { billingZh } from "../lib/i18n/billing.zh";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

describe("Paddle sandbox period-end billing UI", () => {
  test("client exposes authenticated GET, POST schedule, and DELETE cancel contracts", () => {
    const client = source("../lib/workspace-billing.ts");
    expect(client).toContain("sandboxPeriodEndPath");
    expect(client).toContain("readSandboxPeriodEndChange");
    expect(client).toContain("scheduleSandboxPeriodEndChange");
    expect(client).toContain("cancelSandboxPeriodEndChange");
    expect(client).toContain('method: "POST"');
    expect(client).toContain('method: "DELETE"');
  });

  test("scope-gated UI renders schedule/cancel controls and safe 409 copy", () => {
    const screen = source("./SandboxBillingChange.svelte");
    expect(screen).toContain("periodEndEnabled");
    expect(screen).toContain("schedulePeriodEnd");
    expect(screen).toContain("cancelPeriodEnd");
    expect(screen).toContain("periodEndChange?.inFlight");
    expect(screen).toContain("periodEndDraft");
    expect(screen).toContain("periodEndNeedsRefresh");
    expect(screen).toContain("paddle-change-period-end-pending");
    for (const code of ["paddle-change-unavailable", "paddle-change-period-ended", "paddle-change-seats-in-use",
      "paddle-change-conflict", "paddle-change-cancel-window-closed", "paddle-change-provider-mismatch", "paddle-change-no-pending"]) {
      expect(screen).toContain(code);
    }
    for (const label of ["confirmButton", "back", "cancel", "refresh", "scheduleTeam", "scheduleSeats"]) {
      expect(screen).toContain(`copy.periodEnd.${label}`);
    }
    expect(screen).toContain("paddle-change-seats-in-use");
    expect(screen).toContain("paddle-change-period-end-pending");
    expect(screen).toContain("@media (max-width: 420px)");
    expect(screen).toContain('type="button"');
    expect(billingZh.periodEnd.scheduleTeam).toBe("预约降到 Team");
    expect(billingEn.periodEnd.scheduleTeam).toBe("Schedule downgrade to Team");
    expect(billingZh.periodEnd.cancel).toBe("撤回期末预约");
    expect(billingEn.periodEnd.cancel).toBe("Cancel scheduled change");
  });
});
