import type { Locale } from "./locales";

// The approved trial is a separate offer, not a billing period on a hosted plan.
export const trialOffer = {
  en: "After review, eligible organizations can start a 7-day Pro trial. No card is required and the trial does not convert to a paid plan automatically. After the trial, Hosted Team is the option for continued collaboration where hosted plans are available. It requires a separate purchase.",
  zh: "机构申请经审核通过后，可开通七日 Pro 试用。无需绑卡，到期不自动转为付费。在托管套餐可售地区，试用后如需继续团队协作，可另购 Hosted Team。",
} as const satisfies Readonly<Record<Locale, string>>;
