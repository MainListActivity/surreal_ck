import { formatFor } from "./i18n/format";
import type { Locale } from "./i18n/locale";

// 展示目录价，实际税费和金额仍由结算页确认。金额单位为分。
const prices = new Map<string, number>([
  ["team_usd_monthly", 4900], ["team_usd_annual", 46800], ["team_cny_annual_once", 168000],
  ["business_usd_monthly", 9900], ["business_usd_annual", 94800], ["business_cny_annual_once", 328000],
]);

export function hostedPrice(plan: string, language: Locale, seats = 1): string {
  const cents = prices.get(plan);
  if (!cents || !Number.isInteger(seats) || seats < 1 || seats > 100) return "";
  const currency = plan.includes("_cny_") ? "CNY" : "USD";
  const amount = formatFor(language).currency(cents * seats / 100, currency);
  const monthly = plan.endsWith("_monthly");
  if (language === "zh") return amount + (seats === 1 ? " / 席" : " 合计") + (monthly ? " / 月" : " / 年");
  return amount + (seats === 1 ? " / seat" : " total") + (monthly ? " / month" : " / year");
}
