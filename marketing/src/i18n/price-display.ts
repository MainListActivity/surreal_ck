// 两个语言版本共用已有的展示价格；不用于创建交易。
interface Price {
  readonly usd: string;
  readonly eur?: string;
  readonly cny: string;
}

export const privateCloud: ReadonlyArray<{ item: string; price: Price; note: string }> = [
  { item: "Software license", price: { usd: "$6,900", eur: "€6,900", cny: "¥29,800" }, note: "One-time. Unlimited users, one production deployment. Automated delivery into your cloud is in development; first 12 months of updates and support included." },
  { item: "Support & updates", price: { usd: "$1,380 / year", eur: "€1,380 / year", cny: "¥5,980 / year (one-time)" }, note: "Optional, from year two. If you don't renew, your installed software keeps working." },
  { item: "Onboarding package", price: { usd: "$1,500", eur: "€1,500", cny: "¥6,800" }, note: "Optional, one-time: data migration, template setup and two training sessions." },
  { item: "Consulting", price: { usd: "$150 / hour", eur: "€150 / hour", cny: "¥800 / hour" }, note: "Prepaid in 10-hour packs." },
];

// USD annual totals match server/scripts/billing/paddle-catalog.ts: team_usd_annual=46800 and business_usd_annual=94800 (cents).\nexport const hosted: ReadonlyArray<{ plan: string; annual: Price; monthly: string; minimum: string; features: string; featuresZh: string }> = [
  { plan: "Team", annual: { usd: "Equivalent to $39 / seat / month when billed annually; $468 / seat / year", cny: "¥1,680 / seat / year" }, monthly: "$49", minimum: "3 seats", features: "Workspaces and linked tables, team meetings with live transcription (5 hours per seat per month, pooled), AI assistant (200 AI credits per seat per month, pooled), email support.", featuresZh: "工作区与关联表、团队会议实时转写（每席每月 5 小时，池化）、AI 助手（每席每月 200 AI 额度，池化）、邮件支持。" },
  { plan: "Business", annual: { usd: "Equivalent to $79 / seat / month when billed annually; $948 / seat / year", cny: "¥3,280 / seat / year" }, monthly: "$99", minimum: "3 seats", features: "Everything in Team, plus the external collaborator portal, roster-verified meetings and voting, meeting evidence records, 600 AI credits and 15 transcription hours per seat per month, and priority support.", featuresZh: "包含 Team 全部功能，并增加外部协作者门户、名册核验会议与表决、会议存证、每席每月 600 AI 额度和 15 小时转写，以及优先支持。" },
];
