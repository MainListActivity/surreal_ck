import { caseCurrency } from "@surreal-ck/shared/claims-portal";
import { localeTag, type Locale } from "./locale";
import { caseMoneyZh } from "./case-money.zh";

export function caseMoney(language: Locale, code?: string | null) {
  const currency = caseCurrency(code);
  const unit = language === "zh" && currency === "CNY" ? caseMoneyZh.cnyUnit : currency;
  const format = new Intl.NumberFormat(localeTag(language), {
    style: "currency", currency, currencyDisplay: language === "zh" && currency === "CNY" ? "narrowSymbol" : "code",
  });
  return {
    currency,
    unit,
    label: (text: string) => language === "zh" ? text + "（" + unit + "）" : text + " (" + unit + ")",
    format: (value: number | null | undefined) => value == null ? "—" : format.format(value),
  };
}
