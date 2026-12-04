import { lstat } from "node:fs/promises";
import { z } from "zod";
import { selfHostedAdmin } from "@surreal-ck/shared/self-host-license";
import { DeliveryError } from "./ssh";

const handoff = z.strictObject({
  administrator: selfHostedAdmin,
  confidentialClientSecret: z.string().min(1).max(4096).regex(/^[^\r\n]+$/u).refine(value => !value.includes("\0")),
  activationUrl: z.url(),
  backupRcloneConfig: z.string().min(1).max(32_768),
  backupRecipientPem: z.string().min(1).max(16_384),
});

export type IdentityHandoff = z.infer<typeof handoff>;

export interface IdentityProvisioningAdapter {
  resolve(input: { orderId: string; issuer: string }): Promise<IdentityHandoff>;
}

export function preProvisionedIdentity(path: string): IdentityProvisioningAdapter {
  return {
    async resolve({ orderId, issuer }) {
      try {
        const file = await lstat(path);
        if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0 || file.size > 65_536) throw new Error();
        const record = z.strictObject({ orderId: z.literal(orderId), issuer: z.literal(issuer), handoff }).parse(await Bun.file(path).json());
        const url = new URL(record.handoff.activationUrl);
        if (url.origin !== new URL(issuer).origin || url.pathname !== "/activate-account" || !url.searchParams.get("token")
          || url.username || url.password || url.hash) throw new Error();
        return record.handoff;
      } catch {
        throw new DeliveryError("受限交接文件权限、订单、IdP 或激活链接格式无效。");
      }
    },
  };
}
