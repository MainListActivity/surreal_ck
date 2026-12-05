import { join } from "node:path";
import type { DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { preProvisionedIdentity, type IdentityProvisioningAdapter } from "../identity";
import { httpsOrigin, maHonoIdentityProvisioning, readOrderAdministrator } from "../ma-hono-identity";
import { readPrivateFile } from "../private-state";
import { DeliveryError } from "../ssh";

export type CloudIdentity = (source: string, context: {
  lease: Pick<DeliveryLease, "orderId" | "stage" | "consent" | "cloud">;
  renewLease: () => Promise<boolean>;
  signal: AbortSignal;
}) => IdentityProvisioningAdapter;

export async function cloudIdentity(
  stateDir: string,
  env: { DEPLOYER_MA_HONO_ORIGIN?: string; DEPLOYER_MA_HONO_TOKEN_FILE?: string },
  fetcher?: Parameters<typeof maHonoIdentityProvisioning>[0]["fetcher"],
): Promise<CloudIdentity> {
  const tokenPath = env.DEPLOYER_MA_HONO_TOKEN_FILE;
  if (!tokenPath) return source => preProvisionedIdentity(join(source, "identity.json"));
  const adminOrigin = httpsOrigin(env.DEPLOYER_MA_HONO_ORIGIN ?? "");
  const adminToken = await readPrivateFile(tokenPath, 2048).then(value => value.trim()).catch(() => {
    throw new DeliveryError("交付服务的 ma_hono 管理凭据文件不可读或权限无效。");
  });
  return (source, { lease, renewLease, signal }) => ({
    async resolve(input) {
      const administrator = await readOrderAdministrator(join(source, "administrator.json"), lease.orderId);
      return maHonoIdentityProvisioning({
        stateDir, adminOrigin, adminToken, fetcher, signal,
        provisioning: {
          administrator,
          authorize: async ({ orderId, appDomain }) => {
            if (signal.aborted || lease.orderId !== orderId || lease.stage !== "deploying" || !lease.consent
              || (lease.cloud.domain !== undefined && lease.cloud.domain !== appDomain)) return false;
            return await renewLease() && !signal.aborted;
          },
        },
      }).resolve(input);
    },
  });
}
