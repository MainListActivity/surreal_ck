import { lstat } from "node:fs/promises";
import { z } from "zod";
import { selfHostedAdmin } from "@surreal-ck/shared/self-host-license";
import { DeliveryError } from "./ssh";

const secretValue = z.string().min(1).max(4096).regex(/^[^\r\n]+$/u).refine(value => !value.includes("\0"));

const handoff = z.strictObject({
  administrator: selfHostedAdmin,
  clientSecret: secretValue,
  activationUrl: z.url(),
  // 人工预建时由运营在 IdP 客户端配置并随交接给出；自动适配可改为主机生成后 bindHook。
  hookSecret: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/u).optional(),
});

export type IdentityHandoff = z.infer<typeof handoff>;

export interface IdentityProvisioningAdapter {
  resolve(input: { orderId: string; issuer: string }): Promise<IdentityHandoff>;
  /** 把客户主机生成的 hook secret 配置到本单 IdP 客户端，须幂等。 */
  bindHook?(input: { orderId: string; issuer: string; clientId: string; hookUrl: string; secret: string }): Promise<void>;
}

export function checkActivationUrl(activationUrl: string, issuer: string): void {
  const url = new URL(activationUrl);
  if (url.origin !== new URL(issuer).origin || url.pathname !== "/activate-account" || !url.searchParams.get("token")
    || url.username || url.password || url.hash) throw new Error("invalid activation url");
}

export function preProvisionedIdentity(path: string): IdentityProvisioningAdapter {
  return {
    async resolve({ orderId, issuer }) {
      try {
        const file = await lstat(path);
        if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0 || file.size > 65_536) throw new Error();
        const record = z.strictObject({ orderId: z.literal(orderId), issuer: z.literal(issuer), handoff }).parse(await Bun.file(path).json());
        checkActivationUrl(record.handoff.activationUrl, issuer);
        if (!record.handoff.hookSecret) throw new Error();
        return record.handoff;
      } catch {
        throw new DeliveryError("受限交接文件权限、订单、IdP、hook secret 或激活链接格式无效。");
      }
    },
  };
}
