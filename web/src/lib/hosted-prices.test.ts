import { expect, test } from "bun:test";
import { hostedPrice } from "./hosted-prices";

test("升级只展示已知的目录价和所选席位总价", () => {
  for (const [plan, cents] of Object.entries({
    team_usd_monthly: 4900, team_usd_annual: 46800, team_cny_annual_once: 168000,
    business_usd_monthly: 9900, business_usd_annual: 94800, business_cny_annual_once: 328000,
  })) {
    const currency = plan.includes("cny") ? "CNY" : "USD";
    for (const language of ["zh", "en"] as const) {
      for (const seats of [1, 3, 100]) {
        const price = hostedPrice(plan, language, seats);
        expect(price).toContain(currency);
        expect(price.replaceAll(",", "")).toContain((seats * cents / 100).toFixed(2));
      }
    }
  }
  expect(hostedPrice("other", "en")).toBe("");
  expect(hostedPrice("team_usd_annual", "zh", 0)).toBe("");
});
