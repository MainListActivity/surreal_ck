import type { Locale } from "./locales";

// The approved trial is a separate offer, not a billing period on a hosted plan.
export const trialOffer = {
  en: "After review, eligible organizations can start a 7-day Pro trial. No card is required and the trial does not convert to a paid plan automatically. The Pro trial does not itself include Hosted Business. After the trial, buy Hosted Team separately for continued collaboration where hosted plans are available. Choose Hosted Business when you need the external collaborator portal, roster-verified voting or meeting evidence records.",
  zh: "机构申请经审核通过后，可开通七日 Pro 试用。无需绑卡，到期不自动转为付费。Pro 试用本身不包含 Hosted Business。在托管套餐可售地区，试用后如需继续团队协作，可另购 Hosted Team；需要外部协作者门户、名册核验投票或会议存证时，选择 Hosted Business。",
} as const satisfies Readonly<Record<Locale, string>>;
