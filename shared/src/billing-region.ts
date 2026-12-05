/** 欧盟、欧洲经济区、英国及瑞士在托管销售中采用同一限制。 */
const RESTRICTED_HOSTED_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO", "GB", "CH",
]);

export function isHostedRestrictedCountry(country: string): boolean {
  return RESTRICTED_HOSTED_COUNTRIES.has(country);
}

export function billingLegalSet(country: string): "cn" | "eu" | "us" {
  if (country === "CN") return "cn";
  if (isHostedRestrictedCountry(country)) return "eu";
  return "us";
}
