import type { Locale } from "./locales";

// The approved trial is a separate offer, not a billing period on a hosted plan.
export const trialOffer = {
  en: "After review, eligible organizations can start a 7-day Pro trial. No card is required and the trial does not convert to a paid plan automatically.",
  zh: "机构申请经审核通过后，可开通七日 Pro 试用。无需绑卡，到期不自动转为付费。",
} as const satisfies Readonly<Record<Locale, string>>;
