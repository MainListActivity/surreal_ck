type CurrencyCode = "USD" | "EUR" | "CNY";
type TaxCategory =
  | "standard"
  | "saas"
  | "professional-services"
  | "implementation-services"
  | "software-programming-services";

interface Quantity {
  readonly minimum: number;
  readonly maximum: number;
}

interface BillingCycle {
  readonly interval: "month" | "year";
  readonly frequency: number;
}

interface CatalogPrice {
  readonly plan_code: string;
  readonly name: string;
  readonly description: string;
  readonly unit_price: { readonly currency_code: CurrencyCode; readonly amount: `${bigint}` };
  readonly billing_cycle: BillingCycle | null;
  readonly quantity: Quantity;
  readonly tax_mode: "external" | "internal";
}

export interface CatalogProduct {
  readonly plan_code: string;
  readonly name: string;
  readonly description: string;
  readonly tax_category: TaxCategory | null;
  readonly prices: readonly CatalogPrice[];
}

// 定价未设上限时沿用 Paddle 的默认最大数量 100。
const defaultQuantity = { minimum: 1, maximum: 100 } as const;
const licenseQuantity = { minimum: 1, maximum: 1 } as const;
const seatQuantity = { minimum: 3, maximum: 100 } as const;
const annually = { interval: "year", frequency: 1 } as const;
const monthly = { interval: "month", frequency: 1 } as const;

function price<const Code extends string>(
  plan_code: Code,
  name: string,
  unit_price: CatalogPrice["unit_price"],
  description: string,
  billing_cycle: BillingCycle | null = null,
  quantity: Quantity = defaultQuantity,
): CatalogPrice & { readonly plan_code: Code } {
  return {
    plan_code,
    name,
    description,
    unit_price,
    billing_cycle,
    quantity,
    tax_mode: unit_price.currency_code === "CNY" ? "internal" : "external",
  };
}

const licenseDescription = "Perpetual license for one deployment in your own cloud account, with unlimited users, automated delivery, and one year of support and updates.";
const supportDescription = "Optional support and software updates for a Private Cloud installation from year two onwards.";
const onboardingDescription = "Data migration, template setup, and two training sessions for Jiji Workspace.";
const consultingDescription = "Ten prepaid hours of consulting and customization for Jiji Workspace.";

// 商品及价格编码来自 .scratch/pricing/PRICING.md §6，金额来自 §2 和 §3，单位为分。
export const paddleCatalog = [
  {
    plan_code: "pc_license",
    name: "Jiji Workspace Private Cloud License",
    description: licenseDescription,
    tax_category: "standard",
    prices: [
      price("pc_license_usd", "Perpetual license (USD)", { currency_code: "USD", amount: "690000" },
        licenseDescription, null, licenseQuantity),
      price("pc_license_eur", "Perpetual license (EUR)", { currency_code: "EUR", amount: "690000" },
        licenseDescription, null, licenseQuantity),
      price("pc_license_cny", "Perpetual license (CNY)", { currency_code: "CNY", amount: "2980000" },
        licenseDescription, null, licenseQuantity),
    ],
  },
  {
    plan_code: "pc_support",
    name: "Jiji Workspace Private Cloud Support & Updates",
    description: supportDescription,
    tax_category: "professional-services",
    prices: [
      price("pc_support_usd_annual", "Annual support (USD)", { currency_code: "USD", amount: "138000" },
        supportDescription, annually),
      price("pc_support_eur_annual", "Annual support (EUR)", { currency_code: "EUR", amount: "138000" },
        supportDescription, annually),
      price("pc_support_cny_once", "One year of support (one-time)", { currency_code: "CNY", amount: "598000" },
        supportDescription),
    ],
  },
  {
    plan_code: "onboarding",
    name: "Jiji Workspace Onboarding Package",
    description: onboardingDescription,
    tax_category: "implementation-services",
    prices: [
      price("onboarding_usd", "Onboarding (USD)", { currency_code: "USD", amount: "150000" }, onboardingDescription),
      price("onboarding_eur", "Onboarding (EUR)", { currency_code: "EUR", amount: "150000" }, onboardingDescription),
      price("onboarding_cny", "Onboarding (CNY)", { currency_code: "CNY", amount: "680000" }, onboardingDescription),
    ],
  },
  {
    plan_code: "consulting_hours",
    name: "Jiji Workspace Consulting & Customization",
    description: consultingDescription,
    // 同一工时包兼有咨询和软件定制，确认归类后再同步。
    tax_category: null,
    prices: [
      // §2.1 的小时价乘以 §6 的 10 小时。
      price("consulting_10h_usd", "10 hours (USD)", { currency_code: "USD", amount: "150000" }, consultingDescription),
      price("consulting_10h_eur", "10 hours (EUR)", { currency_code: "EUR", amount: "150000" }, consultingDescription),
      price("consulting_10h_cny", "10 hours (CNY)", { currency_code: "CNY", amount: "800000" }, consultingDescription),
    ],
  },
  {
    plan_code: "team",
    name: "Jiji Workspace Team",
    description: "Hosted workspaces, connected tables, team meetings with live transcription, pooled AI credits, and email support.",
    tax_category: "saas",
    prices: [
      // §3 美国年付每席每月 $39，整年收取 $468。
      price("team_usd_annual", "Annual (per seat)", { currency_code: "USD", amount: "46800" },
        "Team, billed annually per seat.", annually, seatQuantity),
      price("team_usd_monthly", "Monthly (per seat)", { currency_code: "USD", amount: "4900" },
        "Team, billed monthly per seat.", monthly, seatQuantity),
      price("team_cny_annual_once", "One year (one-time, per seat)", { currency_code: "CNY", amount: "168000" },
        "One year of Team access per seat, paid upfront.", null, seatQuantity),
    ],
  },
  {
    plan_code: "business",
    name: "Jiji Workspace Business",
    description: "Hosted Team features plus an external collaborator portal, roster-verified meetings and voting, meeting evidence records, higher allowances, and priority support.",
    tax_category: "saas",
    prices: [
      // §3 美国年付每席每月 $79，整年收取 $948。
      price("business_usd_annual", "Annual (per seat)", { currency_code: "USD", amount: "94800" },
        "Business, billed annually per seat.", annually, seatQuantity),
      price("business_usd_monthly", "Monthly (per seat)", { currency_code: "USD", amount: "9900" },
        "Business, billed monthly per seat.", monthly, seatQuantity),
      price("business_cny_annual_once", "One year (one-time, per seat)", { currency_code: "CNY", amount: "328000" },
        "One year of Business access per seat, including insolvency templates and creditor meetings for China.",
        null, seatQuantity),
    ],
  },
  {
    plan_code: "ai_credits_1000",
    name: "Jiji Workspace 1,000 AI Credits",
    description: "1,000 additional hosted AI credits for the current billing period.",
    tax_category: "saas",
    prices: [
      price("ai_credits_usd", "1,000 AI credits", { currency_code: "USD", amount: "2000" },
        "One-time pack of 1,000 hosted AI credits for the current billing period."),
    ],
  },
] as const satisfies readonly CatalogProduct[];
