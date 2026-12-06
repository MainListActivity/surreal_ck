import { join } from "node:path";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { isMainlandRegion, type DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { addOrderKey, orderAgent } from "../agent";
import { atomicFile } from "../atomic-file";
import { deliver } from "../install";
import type { LicenseIssuer } from "../license";
import { finishRevocation, isRevoked, orderKeyRevocationScript, parseEndpoint, type Order } from "../order";
import { stateDir } from "../render";
import { quoteShell, runSsh, type executeSsh, type SshAudit } from "../ssh";
import type { CloudIdentity } from "./identity";
import { CloudOrderFiles, readPrivate } from "./local";
import { apiFailure, type CloudSession } from "./types";
import type { ProvisionedCloud } from "./tofu";

type HostInput = {
  lease: DeliveryLease;
  output: ProvisionedCloud;
  files: CloudOrderFiles;
  readConsole: CloudSession["console"];
  signal: AbortSignal;
};
export type CloudHost = {
  install(input: HostInput & { renewLease: () => Promise<boolean> }): Promise<void>;
  revoke(input: HostInput): Promise<void>;
  abandon(files: CloudOrderFiles): Promise<void>;
};

export function consoleHostKey(console: string, orderId: string): string | undefined {
  const prefix = "MAPLAYER_HOST_KEY " + orderId + " ";
  const keys = [...new Set(console.split(/\r?\n/u).flatMap(line => {
    const key = line.trim().startsWith(prefix) ? line.trim().slice(prefix.length) : undefined;
    return key && /^ssh-ed25519 [A-Za-z\d+/]{68}$/u.test(key) ? [key] : [];
  }))];
  if (keys.length > 1) apiFailure();
  return keys[0];
}

async function keyFile(files: CloudOrderFiles) {
  return join(await files.directory(), "id_ed25519.pub");
}

function keyBlob(publicKey: string, orderId: string) {
  const blob = /^ssh-ed25519 ([A-Za-z\d+/]{68}) /u.exec(publicKey)?.[1];
  if (!blob || publicKey !== "ssh-ed25519 " + blob + " maplayer-order:" + orderId) apiFailure();
  return blob;
}

async function hostOrder(input: HostInput, publicKey: string, agentSocket?: string): Promise<Order> {
  const { files, output } = input;
  const dir = await files.directory();
  return {
    target: {
      ...parseEndpoint(output.public_ip, output.ssh_user, 22),
      agentSocket: await orderAgent(agentSocket), publicKeyPath: await keyFile(files), knownHostsPath: join(dir, "known_hosts"),
    },
    publicKey,
    publicKeyBlob: keyBlob(publicKey, files.orderId),
    revokedPath: join(dir, "revoked"),
  };
}

async function pinHost(input: HostInput, order: Order) {
  if (await readPrivate(order.target.knownHostsPath)) return;
  const readConsole = input.readConsole ?? apiFailure();
  for (let attempt = 0; attempt < 60; attempt++) {
    input.signal.throwIfAborted();
    const key = consoleHostKey(await readConsole(input.output.instance_id), input.files.orderId);
    if (key) {
      await atomicFile(order.target.knownHostsPath, order.target.host + " " + key + "\n");
      return;
    }
    await Bun.sleep(5_000);
  }
  apiFailure();
}

async function waitForCloudInit(input: HostInput, order: Order, audit: SshAudit[], execute?: typeof executeSsh) {
  const mount = input.lease.cloud.provider === "digitalocean"
    ? " && [ \"$(findmnt -n -o SOURCE --mountpoint " + quoteShell(stateDir) + ")\" = \"$(readlink -e "
      + quoteShell("/dev/disk/by-id/scsi-0DO_Volume_" + cloudOrderNames(input.lease.orderId).resource) + ")\" ]"
      + " && mountpoint -q " + quoteShell(stateDir)
    : "";
  for (let attempt = 0; attempt < 30; attempt++) {
    input.signal.throwIfAborted();
    try {
      await runSsh({
        target: order.target, step: "cloud-init", audit, signal: input.signal,
        script: "cloud-init status --wait >/dev/null" + mount + " && printf 'SCK_CLOUD_INIT_READY_V1\\n'\n",
        parse: output => output === "SCK_CLOUD_INIT_READY_V1\n" ? true : undefined,
      }, execute);
      return;
    } catch {
      input.signal.throwIfAborted();
      await Bun.sleep(5_000);
    }
  }
  apiFailure();
}

async function withAudit<T>(files: CloudOrderFiles, stage: "install" | "revoke", callback: (audit: SshAudit[]) => Promise<T>) {
  const audit: SshAudit[] = [];
  try {
    return await callback(audit);
  } finally {
    await atomicFile(join(await files.directory(), stage + "-ssh-audit.json"), JSON.stringify(audit));
  }
}

export function sshCloudHost(inputRoot: string, licenseIssuer: Pick<LicenseIssuer, "issue">, identity: CloudIdentity,
  options: { execute?: typeof executeSsh; agentSocket?: string } = {},
): CloudHost {
  return {
    install: async (input) => {
      const key = await input.files.sshKey();
      const order = await hostOrder(input, key.publicKey, options.agentSocket);
      if (await isRevoked(order)) apiFailure();
      await pinHost(input, order);
      await atomicFile(order.target.publicKeyPath, key.publicKey + "\n");
      await addOrderKey(order.target.agentSocket, input.files.orderId, key.privateKey);
      const source = join(inputRoot, input.files.orderId);
      const report = await withAudit(input.files, "install", async audit => {
        if (!input.readConsole) await waitForCloudInit(input, order, audit, options.execute);
        return deliver({
          order, orderId: input.files.orderId, planFile: join(source, "plan.json"), releaseKeyFile: join(source, "release-key.pem"),
          identity: identity(source, input), licenseIssuer, audit, signal: input.signal,
          cloud: {
            publicIPv4: input.output.public_ip, region: isMainlandRegion(input.lease.cloud.region) ? "cn" : "global",
            domain: input.lease.cloud.domain, bucket: input.output.bucket.name,
            architecture: input.lease.plan?.provisioning?.architecture,
          },
        }, options.execute);
      });
      await atomicFile(join(await input.files.directory(), "delivery-report.json"), JSON.stringify({ ...report, cloud: input.output }));
    },
    revoke: async (input) => {
      const publicKey = (await readPrivate(await keyFile(input.files)))?.toString("utf8").trimEnd() ?? apiFailure();
      const order = await hostOrder(input, publicKey, options.agentSocket);
      if (!await isRevoked(order)) {
        const receipt = "MAPLAYER_KEY_REVOKED " + input.files.orderId + " " + order.publicKeyBlob;
        const readReceipt = async () => (await input.readConsole?.(input.output.instance_id))?.split(/\r?\n/u)
          .some(line => line.trim() === receipt) ?? false;
        if (!await readReceipt()) {
          const key = await input.files.sshKey();
          await addOrderKey(order.target.agentSocket, input.files.orderId, key.privateKey);
          const attempted = join(await input.files.directory(), "revoke-attempted");
          const retrying = !input.readConsole && Boolean(await readPrivate(attempted));
          if (!input.readConsole && !retrying) await atomicFile(attempted, "1\n");
          const args = [order.publicKeyBlob, ...(input.readConsole ? [input.files.orderId] : [])];
          try {
            await withAudit(input.files, "revoke", async audit => runSsh({
              target: order.target, step: "revoke-order-key", audit, signal: input.signal,
              script: "set -- " + args.map(quoteShell).join(" ") + "\n" + await orderKeyRevocationScript(),
              acceptAuthRejected: retrying ? true : undefined,
              parse: output => output === "SCK_ORDER_KEY_REVOKED_V1\n" ? true : undefined,
            }, options.execute));
          } catch (error) {
            if (input.signal.aborted || !await readReceipt()) throw error;
          }
        }
      }
      await finishRevocation(order);
    },
    abandon: async (files) => {
      const path = await keyFile(files);
      const publicKey = (await readPrivate(path))?.toString("utf8").trimEnd();
      if (!publicKey) return;
      // 回滚已回读云主机不存在，直接销毁 agent 中的本地订单身份。
      await finishRevocation({
        target: { host: "localhost", user: "ubuntu", port: 22,
          agentSocket: await orderAgent(options.agentSocket), publicKeyPath: path, knownHostsPath: path },
        publicKey, publicKeyBlob: keyBlob(publicKey, files.orderId), revokedPath: join(await files.directory(), "revoked"),
      });
    },
  };
}
