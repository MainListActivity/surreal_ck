import { join } from "node:path";
import { z } from "zod";
import {
  cloudGrantSchemas, cloudRevocationCommand, type CloudAuthorizationConfig, type CloudGrant,
} from "@surreal-ck/shared/delivery-cloud-authorization";
import {
  cloudSizes, DELIVERY_LEASE_MS, deliveryLease, terminalDeliveryState,
  type CheckpointResult, type DeliveryLease,
} from "@surreal-ck/shared/delivery-order";
import type { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import type { DeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { atomicFile } from "../atomic-file";
import type { CloudHost } from "./host";
import { ApiError, json } from "./io";
import { CloudOrderFiles, readPrivate } from "./local";
import { approvedInfrastructure, instanceType, outputSchema, planFor } from "./plan";
import { apiFailure, CloudError, type CloudAdapters, type CloudResource, type CloudSession } from "./types";
import type { CloudProvisioner } from "./tofu";

type Options = {
  adapters: CloudAdapters;
  authorization: CloudAuthorizationConfig;
  productionCidr: string;
  stateDir: string;
  control: Pick<DeliveryControlClient, "claim" | "renew" | "checkpoint">;
  vault: Pick<DeliveryCredentialVault, "decrypt" | "erase">;
  provisioner: CloudProvisioner;
  host: CloudHost;
  wait?: (ms: number) => Promise<unknown>;
};

async function grantFor(lease: DeliveryLease, vault: Options["vault"]): Promise<CloudGrant> {
  const bytes = await vault.decrypt(lease.credentialId).catch(() => { throw new CloudError("credentials_unavailable"); });
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new CloudError("credentials_invalid");
  } finally {
    bytes.fill(0);
  }
  const role = z.object({ roleArn: z.string() }).safeParse(raw).data?.roleArn;
  const rootArn = role && (/^arn:aws[^:]*:iam::\d+:root$/u.test(role) || /^acs:ram::\d+:(?:root)?$/u.test(role)
    || /^qcs::cam::uin\/\d+:root$/u.test(role));
  const tencentKeyPair = lease.cloud.provider === "tencent" && z.object({
    secretId: z.string(), secretKey: z.string(),
  }).safeParse(raw).success;
  const huaweiRoot = lease.cloud.provider === "huawei" && (
    /^iam::[a-f0-9]{32}:root$/u.test(z.object({ agencyUrn: z.string() }).safeParse(raw).data?.agencyUrn ?? "")
    || z.union([
      z.object({ accessKey: z.string(), secretKey: z.string() }),
      z.object({ ak: z.string(), sk: z.string() }),
      z.object({ accessKeyId: z.string(), secretAccessKey: z.string() }),
    ]).safeParse(raw).success
  );
  const volcengineRoot = lease.cloud.provider === "volcengine" && (
    /^trn:iam::\d+:root$/u.test(z.object({ roleTrn: z.string() }).safeParse(raw).data?.roleTrn ?? "")
    || z.union([
      z.object({ accessKey: z.string(), secretKey: z.string() }),
      z.object({ ak: z.string(), sk: z.string() }),
      z.object({ accessKeyId: z.string(), secretAccessKey: z.string() }),
    ]).safeParse(raw).success
  );
  if (rootArn || tencentKeyPair || huaweiRoot || volcengineRoot) {
    throw new CloudError("root_credential");
  }
  const parse = <T extends z.ZodType>(schema: T) => {
    const result = schema.safeParse(raw);
    if (!result.success) throw new CloudError("credentials_invalid");
    return result.data;
  };
  const provider = lease.cloud.provider;
  switch (provider) {
    case "aws": return { provider, ...parse(cloudGrantSchemas.aws) };
    case "gcp": return { provider, ...parse(cloudGrantSchemas.gcp) };
    case "azure": return { provider, ...parse(cloudGrantSchemas.azure) };
    case "aliyun": return { provider, ...parse(cloudGrantSchemas.aliyun) };
    case "tencent": return { provider, ...parse(cloudGrantSchemas.tencent) };
    case "hetzner": return { provider, ...parse(cloudGrantSchemas.hetzner) };
    case "huawei": return { provider, ...parse(cloudGrantSchemas.huawei) };
    case "digitalocean": return { provider, ...parse(cloudGrantSchemas.digitalocean) };
    case "oci": return { provider, ...parse(cloudGrantSchemas.oci) };
    case "volcengine": return { provider, ...parse(cloudGrantSchemas.volcengine) };
  }
}

async function openSession(options: Options, lease: DeliveryLease, grant: CloudGrant, signal: AbortSignal): Promise<CloudSession> {
  if (!options.authorization[grant.provider]) throw new CloudError("adapter_unavailable");
  const api = options.adapters;
  let session: CloudSession | undefined;
  switch (grant.provider) {
    case "aws": session = await api.aws?.open(lease, grant, signal); break;
    case "gcp": session = await api.gcp?.open(lease, grant, signal); break;
    case "azure": session = await api.azure?.open(lease, grant, signal); break;
    case "aliyun": session = await api.aliyun?.open(lease, grant, signal); break;
    case "tencent": session = await api.tencent?.open(lease, grant, signal); break;
    case "hetzner": session = await api.hetzner?.open(lease, grant, signal); break;
    case "huawei": session = await api.huawei?.open(lease, grant, signal); break;
    case "digitalocean": session = await api.digitalocean?.open(lease, grant, signal); break;
    case "oci": session = await api.oci?.open(lease, grant, signal); break;
    case "volcengine": session = await api.volcengine?.open(lease, grant, signal); break;
  }
  if (!session) throw new CloudError("adapter_unavailable");
  if (session.identity === "root") throw new CloudError("root_credential");
  return session;
}

async function preflight(options: Options, lease: DeliveryLease, grant: CloudGrant, session: CloudSession): Promise<CheckpointResult> {
  const permissions = await session.permissions().catch((error: unknown) => {
    if (error instanceof ApiError && [401, 403].includes(error.status)) throw new CloudError("permission_mismatch");
    throw error;
  });
  if (permissions.missing.length || permissions.excess) throw new CloudError("permission_mismatch", permissions);
  const type = instanceType(lease.cloud);
  const location = await session.location(type);
  if (!location) throw new CloudError("region_unavailable");
  const quota = await session.quota(type, location);
  if ((!quota && lease.cloud.provider !== "hetzner") || (quota && (
    !Number.isFinite(quota.ipv4) || !Number.isFinite(quota.vcpu)
    || quota.vcpu < cloudSizes[lease.cloud.size].vcpu || quota.ipv4 < 1
  ))) throw new CloudError("quota_insufficient");
  const digest = await options.provisioner.digest(lease.cloud.provider);
  return {
    kind: "plan",
    plan: planFor(lease.cloud, location, digest, options.productionCidr,
      cloudRevocationCommand(options.authorization, lease.orderId, lease.cloud, grant)),
  };
}

export async function rollbackCloud(session: CloudSession, order: string, resources: readonly CloudResource[], signal: AbortSignal,
  wait: (ms: number) => Promise<unknown> = Bun.sleep) {
  const key = (item: CloudResource) => item.kind + ":" + item.id;
  const known = new Map(resources.map(item => [key(item), item]));
  let emptyReads = 0;
  for (let attempt = 0; attempt < 32; attempt++) {
    signal.throwIfAborted();
    const current = await session.inventory([...known.values()]);
    if (current.some(item => item.orderTag !== order)) apiFailure();
    if (current.length === 0) {
      if (++emptyReads === 2) return;
    } else {
      emptyReads = 0;
      for (const item of current.sort((a, b) => a.rank - b.rank)) {
        signal.throwIfAborted();
        known.set(key(item), { id: item.id, kind: item.kind });
        try {
          await item.remove();
        } catch (error) {
          if (!(error instanceof ApiError && error.retryable)) throw error;
        }
      }
    }
    await wait(Math.min(1_000 + attempt * 250, 5_000));
  }
  apiFailure();
}

const receipt = z.strictObject({ planHash: z.string(), output: outputSchema });

async function perform(options: Options, lease: DeliveryLease, signal: AbortSignal, renewLease: () => Promise<boolean>): Promise<CheckpointResult> {
  const grant = await grantFor(lease, options.vault);
  const session = await openSession(options, lease, grant, signal);
  if (lease.stage === "preflight") return preflight(options, lease, grant, session);
  const files = new CloudOrderFiles(options.stateDir, lease.orderId);
  const plan = lease.plan ?? apiFailure();
  const planHash = lease.consent?.planHash ?? apiFailure();
  const receiptPath = join(await files.directory(), "provisioned.json");
  const raw = await readPrivate(receiptPath);
  const provisioned = raw ? json(receipt, JSON.parse(raw.toString("utf8")) as unknown) : undefined;
  if (provisioned && provisioned.planHash !== planHash) apiFailure();

  if (lease.stage === "rolling_back") {
    const known = [...lease.resources, ...(provisioned?.output.resource_ids ?? [])];
    await rollbackCloud(session, lease.orderId, known, signal, options.wait);
    await options.host.abandon(files);
    await files.eraseSsh();
    return { kind: "advance" };
  }

  const digest = await options.provisioner.digest(lease.cloud.provider);
  approvedInfrastructure(lease.cloud, plan, digest, options.productionCidr);
  if (lease.stage === "provisioning") {
    if (provisioned) return { kind: "advance", resources: provisioned.output.resource_ids };
    const { publicKey } = await files.sshKey();
    const output = await options.provisioner.apply({
      order: files, cloud: lease.cloud, plan, publicKey, account: session, signal,
      discovered: await session.inventory([]),
    });
    await atomicFile(receiptPath, JSON.stringify({ planHash, output }));
    return { kind: "advance", resources: output.resource_ids };
  }

  const output = provisioned?.output ?? apiFailure();
  const target = { files, lease, output, readConsole: session.console, signal };
  if (lease.stage === "deploying") {
    await options.host.install({ ...target, renewLease });
    return { kind: "advance" };
  }

  // 必须先在可连接的会话中删除公钥，再关端口。两步均可从回执恢复。
  await options.host.revoke(target);
  const publicKey = (await readPrivate(join(await files.directory(), "id_ed25519.pub")))?.toString("utf8").trimEnd() ?? apiFailure();
  const discovered = await session.inventory(output.resource_ids);
  await options.provisioner.closeSsh({ order: files, cloud: lease.cloud, plan, account: session, publicKey, discovered, signal });
  await files.eraseSsh();
  return { kind: "advance" };
}

export function cloudWorker(options: Options) {
  return async (
    claim?: Parameters<Options["control"]["claim"]>[0], shutdown?: AbortSignal, onClaimed?: () => void,
  ): Promise<boolean> => {
    shutdown?.throwIfAborted();
    const next = await options.control.claim(claim);
    if (!next) return false;
    const lease = json(deliveryLease, next);
    onClaimed?.();
    const abort = new AbortController();
    const signal = shutdown ? AbortSignal.any([abort.signal, shutdown]) : abort.signal;
    let renewing: Promise<boolean> | undefined;
    const renew = () => renewing ??= options.control.renew(lease.orderId, lease.leaseId)
      .catch(() => false)
      .then(ok => { if (!ok) abort.abort(); return ok; })
      .finally(() => { renewing = undefined; });
    const interval = setInterval(() => { void renew(); }, Math.floor(DELIVERY_LEASE_MS / 4));
    try {
      await renew();
      signal.throwIfAborted();
      const result = await perform(options, lease, signal, renew).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof CloudError) return {
          kind: "failed", code: error.code, ...(error.permissions ? { permissions: error.permissions } : {}),
        } satisfies CheckpointResult;
        return { kind: "failed", code: "adapter_failed" } satisfies CheckpointResult;
      });
      await renew();
      signal.throwIfAborted();
      const state = await options.control.checkpoint(lease.orderId, lease.leaseId, result);
      if (state && (terminalDeliveryState(state) || state === "preflight_failed")) {
        await options.vault.erase(lease.credentialId);
      }
      return Boolean(state);
    } finally {
      clearInterval(interval);
      await renewing;
    }
  };
}
