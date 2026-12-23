import { createHash } from "node:crypto";
import type { DeliveryLicensePayment } from "@surreal-ck/shared/delivery-order";
import { DeliveryError } from "./ssh";

export const installationIdPattern = /^byoc-i1-[a-f0-9]{48}$/u;

export function legacyTenantSlug(orderId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(orderId)) throw new DeliveryError("订单 ID 格式无效。");
  return "byoc-" + createHash("sha256").update(orderId).digest("hex").slice(0, 40);
}

export function paidOrderLicenseId(payment: Pick<DeliveryLicensePayment, "environment" | "orderId">): string {
  // Same canonical two-part order key as delivery_order and its original license.
  return "lic_" + createHash("sha256").update(JSON.stringify([payment.environment, payment.orderId])).digest("hex");
}

export function installationIdForLicense(licenseId: string): string {
  if (!/^lic_[a-f0-9]{64}$/u.test(licenseId)) throw new DeliveryError("固定安装身份需要本单已核验的许可证编号。");
  return "byoc-i1-" + createHash("sha256").update(JSON.stringify(["surreal-ck-installation-identity-v1", licenseId]))
    .digest("hex").slice(0, 48);
}

export function installationAudience(installationId: string): string {
  return "urn:surreal-ck:installation:" + installationId;
}

export function matchesInstallationOidc(id: string, oidc: { issuer: string; clientId: string; audience: string }): boolean {
  return installationIdPattern.test(id) && oidc.audience === installationAudience(id) &&
    oidc.clientId === id + "-web" && URL.parse(oidc.issuer)?.pathname === "/t/" + id;
}

export function assertInstallationLicense(licenseId: string, installationId?: string): void {
  if (installationId !== undefined && installationId !== installationIdForLicense(licenseId)) {
    throw new DeliveryError("签名发布清单的安装编号与本订单不匹配。");
  }
}
