import { legalVersions } from "./legal/operator";
import { regionProfiles, type RegionId } from "./regions/region";

export const directPurchaseSuccessPaths = { en: "/pricing/claim/", zh: "/zh/pricing/claim/" } as const;

export function checkoutOverlaySettings(
  kind: "public" | "workspace",
  planCode: string,
  origin: string,
  language: string,
): { displayMode: "overlay"; allowLogout?: false; successUrl?: string } {
  if (kind === "workspace") return { displayMode: "overlay", allowLogout: false };
  if (!isHostedCheckoutOffer(planCode)) return { displayMode: "overlay" };
  const locale = /^zh(?:-|$)/iu.test(language) ? "zh" : "en";
  return { displayMode: "overlay", successUrl: new URL(directPurchaseSuccessPaths[locale], origin).href };
}

export function directPurchaseClaimLoginUrl(appUrl: string): string {
  const login = new URL("/auth/login", appUrl);
  login.searchParams.set("returnTo", "/billing/claim");
  return login.href;
}

export function paddleCheckoutConfig(environment: string | undefined, token: string | undefined, liveAutoProvision?: string) {
  if (liveAutoProvision && liveAutoProvision !== "on" && liveAutoProvision !== "off") {
    throw new Error("PUBLIC_PADDLE_LIVE_AUTO_PROVISION 必须为 on 或 off");
  }
  if (environment !== "sandbox" && environment !== "production") {
    if (environment) throw new Error("PUBLIC_PADDLE_ENVIRONMENT 必须为 sandbox 或 production");
    if (token) throw new Error("设置 PUBLIC_PADDLE_CLIENT_TOKEN 时必须设置 PUBLIC_PADDLE_ENVIRONMENT");
    return undefined;
  }
  if (!token) return undefined;

  const prefix = environment === "sandbox" ? "test_" : "live_";
  if (!token.startsWith(prefix) || token.length === prefix.length) {
    throw new Error(`PUBLIC_PADDLE_CLIENT_TOKEN 必须使用与 ${environment} 对应的 ${prefix} 前缀`);
  }
  return { environment, token, canStartCheckout: environment === "sandbox" || liveAutoProvision === "on" };
}

export function readPaddlePaymentLink(search: string): string | undefined {
  const [transaction, ...extra] = new URLSearchParams(search).getAll("_ptxn");
  return !extra.length && transaction && /^txn_[a-z0-9]{26}$/u.test(transaction) ? transaction : undefined;
}

export function parsePriceMap(raw: string | undefined): ReadonlyMap<string, string> {
  if (!raw) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("PUBLIC_PADDLE_PRICE_MAP 必须是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("PUBLIC_PADDLE_PRICE_MAP 必须是 plan_code 到 Paddle price ID 的映射对象");
  }
  const prices = new Map<string, string>();
  for (const [planCode, priceId] of Object.entries(parsed)) {
    if (!/^[a-z0-9_]+$/u.test(planCode) || typeof priceId !== "string" || !/^pri_[a-z0-9]+$/u.test(priceId)) {
      throw new Error("PUBLIC_PADDLE_PRICE_MAP 必须包含有效的 plan_code 和 pri_ 价格 ID");
    }
    prices.set(planCode, priceId);
  }
  return prices;
}

export function checkoutOffers(region: RegionId) {
  const { currency, modules } = regionProfiles[region];
  const currencyCode = currency === "CNY" ? "cny" : currency === "EUR" ? "eur" : "usd";
  const privateCloud = modules.privateCloud ? [
    { label: "Private Cloud software license", planCode: `pc_license_${currencyCode}`, quantity: 1 },
    { label: region === "cn" ? "Support & updates (one year, one-time)" : "Support & updates (annual)",
      planCode: region === "cn" ? "pc_support_cny_once" : `pc_support_${currencyCode}_annual`, quantity: 1 },
    { label: "Onboarding package", planCode: `onboarding_${currencyCode}`, quantity: 1 },
    { label: "Consulting (10-hour pack)", planCode: `consulting_10h_${currencyCode}`, quantity: 1 },
  ] : [];
  const hosted = modules.hosted ? (["team", "business"] as const).flatMap((plan) => {
    const label = plan === "team" ? "Team" : "Business";
    return region === "cn" ? [
      { label: `${label} (one year, one-time)`, planCode: `${plan}_cny_annual_once`, quantity: 3 },
    ] : [
      { label: `${label} (annual)`, planCode: `${plan}_usd_annual`, quantity: 3 },
      { label: `${label} (monthly)`, planCode: `${plan}_usd_monthly`, quantity: 3 },
    ];
  }) : [];
  return [...privateCloud, ...hosted];
}

export function checkoutCustomData(region: RegionId, planCode: string) {
  return {
    terms_version: legalVersions.terms.version,
    privacy_version: legalVersions.privacy.version,
    refunds_version: legalVersions.refunds.version,
    region,
    plan_code: planCode,
  };
}

export function isHostedCheckoutOffer(planCode: string) {
  return /^(team|business)_(usd_(annual|monthly)|cny_annual_once)$/u.test(planCode);
}

export function readFixedCheckoutEntry(search: string, hash: string) {
  const fragment = new URLSearchParams(hash.replace(/^#/u, ""));
  // Old workspace links are never reinterpreted as public items-based checkout, even after reload.
  if (fragment.has("workspace_checkout")) return { kind: "retired" } as const;
  const params = new URLSearchParams(search);
  const [slug, ...extraSlugs] = fragment.getAll("return_workspace");
  const [reference, ...extraReferences] = fragment.getAll("workspace_checkout_ref");
  const workspace = slug !== undefined || reference !== undefined;
  if (!params.has("_ptxn") && !workspace) return { kind: "public" } as const;
  const transactionId = readPaddlePaymentLink(search);
  if (!transactionId || (workspace && (!slug || !reference || extraSlugs.length || extraReferences.length
    || !safeCheckoutReturnContext(slug, reference)))) return { kind: "invalid" } as const;
  const returnContext = slug && reference ? { slug, reference } : undefined;
  return { kind: "transaction", transactionId, returnContext } as const;
}

export function canContinueLegacyWorkspaceCheckout(enabled: boolean, search: string, hash: string, now: number): boolean {
  return enabled && !new URLSearchParams(search).has("_ptxn") && readWorkspaceCheckout(hash, now).kind === "workspace";
}

export function readWorkspaceCheckout(hash: string, now: number) {
  const params = new URLSearchParams(hash.replace(/^#/u, ""));
  const token = params.get("workspace_checkout");
  if (token === null) return { kind: "public" } as const;

  const customerId = params.get("customer_id");
  const environment = params.get("paddle_environment") ?? "sandbox";
  const expiresAt = Date.parse(params.get("expires_at") ?? "");
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)
    || !customerId || !/^ctm_[a-z0-9]{26}$/u.test(customerId)
    || (environment !== "sandbox" && environment !== "production")
    || !Number.isFinite(expiresAt) || expiresAt <= now) {
    return { kind: "invalid" } as const;
  }
  const [slug, ...extraSlugs] = params.getAll("return_workspace");
  const [reference, ...extraReferences] = params.getAll("return_reference");
  const returnContext = !extraSlugs.length && !extraReferences.length && slug && reference && safeCheckoutReturnContext(slug, reference)
    ? { slug, reference } : undefined;
  return { kind: "workspace", token, customerId, expiresAt, environment, ...(returnContext ? { returnContext } : {}) } as const;
}

function safeCheckoutReturnContext(slug: string | undefined, reference: string | undefined): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/u.test(slug ?? "") && /^[a-f0-9]{64}$/u.test(reference ?? "");
}

export function workspaceCheckoutReturnUrl(slug: string, reference: string, transaction: unknown) {
  if (!safeCheckoutReturnContext(slug, reference) || typeof transaction !== "string" || !/^txn_[a-z0-9]{26}$/u.test(transaction)) return;
  const url = new URL(`/w/${encodeURIComponent(slug)}/billing`, "https://l.maplayer.top");
  url.hash = new URLSearchParams({ checkout_transaction: transaction, checkout_reference: reference }).toString();
  return url.href;
}
