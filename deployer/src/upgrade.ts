import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DELIVERY_LEASE_MS } from "@surreal-ck/shared/delivery-order";
import {
  inMaintenanceWindow, upgradeId, upgradeOffer, upgradeOutcome, upgradeRelease, upgradeReport,
  type DeliveryUpgrade, type UpgradeLease, type UpgradeOutcome, type UpgradeReport,
} from "@surreal-ck/shared/delivery-upgrade";
import type { DeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";
import { z } from "zod";
import { addOrderKey, orderAgent } from "./agent";
import { atomicFile } from "./atomic-file";
import { imageNames, readUpgradeRelease, sha256, upgradePlan } from "./bundle";
import { CloudOrderFiles, privateDirectory, readPrivate } from "./cloud/local";
import { hostScript, rootShell, stageArtifacts } from "./host-ssh";
import type { LicenseIssuer } from "./license";
import { finishRevocation, parseEndpoint, removeOrderIdentity, type Order } from "./order";
import { deploymentBinding, shellVars, stageBundleImages, stateDir as hostState } from "./render";
import { DeliveryError, runSsh, type executeSsh, type SshAudit } from "./ssh";

const upgradeInput = z.strictObject({
  plan: upgradePlan,
  publicKey: z.string().max(2048),
  host: z.string(),
});
type UpgradeInput = z.infer<typeof upgradeInput>;
type Reason = NonNullable<UpgradeOutcome["reason"]>;

function upgradeFiles(stateDir: string, id: string, orderId: string): CloudOrderFiles {
  return new CloudOrderFiles(join(stateDir, "upgrades", upgradeId.parse(id)), orderId);
}

export async function prepareUpgrade(input: {
  id?: string; orderId: string; stateDir: string; planFile: string; releaseKeyFile: string;
  host: string; user: string; knownHostsFile: string; source: string;
  control: Pick<DeliveryControlClient, "offerUpgrade">;
}): Promise<DeliveryUpgrade> {
  const id = input.id ?? randomUUID();
  const plan = upgradePlan.parse(await Bun.file(input.planFile).json());
  if (input.orderId !== plan.orderId) throw new DeliveryError("升级计划与原交付订单不匹配。");
  plan.bundleDirectory = resolve(dirname(input.planFile), plan.bundleDirectory);
  const publicKey = await readFile(input.releaseKeyFile, "utf8");
  const target = await readUpgradeRelease(plan.bundleDirectory, publicKey);
  const endpoint = parseEndpoint(input.host, input.user, 22);
  const knownHosts = await readFile(input.knownHostsFile, "utf8");
  if (knownHosts.length === 0 || knownHosts.length > 64 * 1024) throw new DeliveryError("请提供已核验的 SSH known_hosts。");
  const files = upgradeFiles(input.stateDir, id, plan.orderId);
  const dir = await files.directory();
  const knownHostsPath = join(dir, "known_hosts");
  const recorded = await readPrivate(join(dir, "input.json"));
  const config = JSON.stringify(upgradeInput.parse({ plan, publicKey, host: endpoint.host }));
  if (recorded && (recorded.toString() !== config || (await readPrivate(knownHostsPath))?.toString() !== knownHosts)) {
    throw new DeliveryError("预约 ID 已绑定其他升级输入。");
  }
  await atomicFile(knownHostsPath, knownHosts);
  const pin = await Bun.spawn(["ssh-keygen", "-F", endpoint.host, "-f", knownHostsPath], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  }).exited;
  if (pin !== 0) throw new DeliveryError("known_hosts 缺少该目标主机的已核验公钥。");
  await atomicFile(join(dir, "input.json"), config);
  const saved = await readPrivate(join(dir, "offer.json"));
  const originalOffer = saved ? upgradeOffer.parse(JSON.parse(saved.toString())) : undefined;
  const key = originalOffer?.access.key ?? (await files.sshKey()).publicKey.split(" ")[1];
  const offer = upgradeOffer.parse({
    id, manifest: target.manifest, appDomain: target.release.appDomain,
    release: publicRelease(target.metadata), access: { source: input.source, user: endpoint.user, key },
  });
  if (originalOffer && JSON.stringify(offer) !== JSON.stringify(originalOffer)) throw new DeliveryError("预约已经绑定其他发布清单或 SSH 授权。");
  if (!originalOffer) await atomicFile(join(dir, "offer.json"), JSON.stringify(offer));
  return input.control.offerUpgrade(plan.orderId, offer);
}

function publicRelease(metadata: Awaited<ReturnType<typeof readUpgradeRelease>>["metadata"]) {
  const { name, publishedAt, migration, recoveryGuide } = metadata;
  return upgradeRelease.parse({ name, publishedAt, migration, ...(recoveryGuide && { recoveryGuide }) });
}

function windowPrelude(lease: UpgradeLease): string {
  const { offer, window } = lease;
  return shellVars({
    upgrade_id: offer.id, window_start: unixSeconds(window.startsAt), window_end: unixSeconds(window.endsAt),
    ssh_source: offer.access.source, ssh_user: offer.access.user, key_blob: offer.access.key,
  });
}

function unixSeconds(value: string): string {
  return String(Date.parse(value) / 1000);
}

function parseOutcome(output: string): UpgradeOutcome | undefined {
  const json = /^SCK_UPGRADE_V1 (.+)\n$/u.exec(output)?.[1];
  if (!json) return;
  try {
    return upgradeOutcome.safeParse(JSON.parse(json)).data;
  } catch {
    return;
  }
}

function refused(reason: Reason): UpgradeOutcome {
  return { status: "refused", reason };
}

const interrupted: UpgradeOutcome = { status: "manual_confirmation", reason: "interrupted" };

type Options = {
  stateDir: string;
  control: Pick<DeliveryControlClient, "claimUpgrade" | "renewUpgrade" | "finishUpgrade">;
  licenseIssuer: Pick<LicenseIssuer, "issue">;
  execute?: typeof executeSsh;
  agentSocket?: string;
};

async function applyUpgrade(options: Options, lease: UpgradeLease, order: Order, config: UpgradeInput,
  dir: string, audit: SshAudit[], signal: AbortSignal,
): Promise<UpgradeOutcome> {
  const started = join(dir, "switch-requested");
  const previouslyStarted = await Bun.file(started).exists();
  const invalid = (reason: Reason) => previouslyStarted ? interrupted : refused(reason);
  const target = await readUpgradeRelease(config.plan.bundleDirectory, config.publicKey).catch(() => undefined);
  if (!target || target.manifest !== lease.offer.manifest || target.release.appDomain !== lease.offer.appDomain
    || JSON.stringify(publicRelease(target.metadata)) !== JSON.stringify(lease.offer.release)) return invalid("release_invalid");

  const license = await (async () => {
    const issued = await options.licenseIssuer.issue(lease.orderId);
    const text = await Bun.file(issued.licenseFile).text();
    const payload = verifySelfHostedLicense(JSON.parse(text), target.release.licensePublicKey, issued.licenseId);
    return { text, payload };
  })().catch(() => undefined);
  if (!license || license.payload.updates_until < target.metadata.publishedAt) return invalid("license_ineligible");

  const { release, metadata } = target;
  const binding = deploymentBinding({ orderId: lease.orderId, plan: { licenseId: license.payload.license_id }, release });
  const prelude = `${windowPrelude(lease)}\n${await hostScript("upgrade-window.sh")}`;
  const [hostCommon, statusScript] = await Promise.all([hostScript("host-common.sh"), hostScript("upgrade-status.sh")]);
  const readStatus = () => runSsh({
    target: order.target, step: "upgrade-status", remote: rootShell(order), timeoutMs: 50_000, audit,
    script: `${shellVars({ binding })}\n${hostCommon}\n${prelude}\n${statusScript}`,
    parse: parseOutcome,
  }, options.execute);
  if (previouslyStarted) return readStatus().catch(() => interrupted);
  try {
    await stageArtifacts({ order, binding, release, directory: config.plan.bundleDirectory,
      archives: config.plan.archiveImages, audit, signal, execute: options.execute, upgradePrelude: prelude });
  } catch {
    const last = audit.at(-1)?.result;
    return refused(last === "ssh-failed" || last === "timeout" ? "ssh_unavailable" : "image_mismatch");
  }

  signal.throwIfAborted();
  if (!inMaintenanceWindow(lease.window, Date.now())) return refused("window_closed");
  const imageIds = Object.fromEntries(imageNames.map(name => [name, release.images[name].configDigest]));
  const variables = shellVars({
    binding, order_id: lease.orderId, license_id: license.payload.license_id, architecture: release.architecture,
    app_domain: release.appDomain, signal_domain: release.signalDomain, oidc_issuer: release.oidc.issuer,
    oidc_client: release.oidc.clientId, oidc_audience: release.oidc.audience,
    oidc_ca_digest: release.oidc.caPem ? sha256(release.oidc.caPem) : "", backup_destination: config.plan.backupDestination,
    tls_mode: config.plan.tls, web_digest: release.webDigest, migration: metadata.migration,
    source_server: metadata.from.server, source_surrealdb: metadata.from.surrealdb, target_images: JSON.stringify(imageIds),
  });
  const writeTarget = `write_target_release() {\n  ${Object.entries({
    "image-ids.json": JSON.stringify(imageIds),
    "config/license.json": license.text,
    "config/license-key.pem": release.licensePublicKey,
  }).map(([name, content]) => `put_file '${name}' '${Buffer.from(content).toString("base64")}'`).join("\n  ")}\n}`;
  const script = [hostCommon, variables, prelude, stageBundleImages(release, config.plan.archiveImages), writeTarget,
    await hostScript("stack-common.sh"), await hostScript("upgrade-stack.sh")].join("\n");
  await atomicFile(started, "");

  try {
    return await runSsh({
      target: order.target, step: "upgrade-stack", remote: rootShell(order), timeoutMs: Math.max(1_000, Date.parse(lease.window.endsAt) - Date.now()),
      script, parse: parseOutcome, audit, signal,
    }, options.execute);
  } catch {
    if (!inMaintenanceWindow(lease.window, Date.now())) return interrupted;
    // SSH 断线后回读主机结果。切换是否已发生无法证明时封存本次预约。
    return readStatus().catch(() => interrupted);
  }
}

async function closeHostAccess(options: Options, order: Order, lease: UpgradeLease, audit: SshAudit[]) {
  const { id, access } = lease.offer;
  const { startsAt, endsAt } = lease.window;
  return runSsh({
    target: order.target, step: "close-upgrade-ssh",
    remote: rootShell(order, [`${hostState}/access/${id}/maintenance-access.sh`, "close-report",
      id, unixSeconds(startsAt), unixSeconds(endsAt), access.source, access.user, access.key]),
    script: "", audit,
    parse: (output) => {
      const parts = /^SCK_UPGRADE_ACCESS_V1 (true|false) (true|false)\n$/u.exec(output);
      if (parts) return { publicKeyRemoved: parts[1] === "true", port22Closed: parts[2] === "true" };
    },
  }, options.execute);
}

async function runUpgrade(options: Options, lease: UpgradeLease, signal: AbortSignal): Promise<UpgradeReport> {
  await privateDirectory(join(options.stateDir, "upgrades"));
  const files = upgradeFiles(options.stateDir, lease.offer.id, lease.orderId);
  const dir = await files.directory();
  const reportPath = join(dir, "upgrade-report.json");
  const previous = await readPrivate(reportPath);
  if (previous) return upgradeReport.parse(JSON.parse(previous.toString()));
  const resultPath = join(dir, "outcome.json");
  const socketPath = join(dir, "agent-socket");
  const publicKeyPath = join(dir, "id_ed25519.pub");
  const publicKeyBlob = lease.offer.access.key;
  const removeIdentity = (agentSocket: string) => removeOrderIdentity({ target: { agentSocket, publicKeyPath }, publicKeyBlob });
  const audit: SshAudit[] = [];
  let order: Order | undefined;
  let outcome: UpgradeOutcome = { status: "expired", reason: "window_closed" };
  let cleanup: UpgradeReport["cleanup"] = { publicKeyRemoved: false, port22Closed: false, localKeyErased: false };
  try {
    const recovered = await readPrivate(resultPath);
    const config = upgradeInput.parse(JSON.parse((await readPrivate(join(dir, "input.json")))?.toString() ?? "null"));
    if (config.plan.orderId !== lease.orderId) throw new DeliveryError("升级输入不属于本单。");
    if (inMaintenanceWindow(lease.window, Date.now()) && await readPrivate(join(dir, "ssh-key.enc"))) {
      const key = await files.sshKey();
      if (key.publicKey.split(" ")[1] !== publicKeyBlob) throw new DeliveryError("升级公钥与客户确认记录不一致。");
      const agentSocket = await orderAgent(options.agentSocket);
      const priorSocket = (await readPrivate(socketPath))?.toString();
      if (priorSocket && priorSocket !== agentSocket) await removeIdentity(priorSocket);
      // 先记住 agent，进程异常退出且窗口到期后仍可按公钥清除本地身份。
      await atomicFile(socketPath, agentSocket);
      order = { target: { ...parseEndpoint(config.host, lease.offer.access.user, 22), agentSocket,
        publicKeyPath, knownHostsPath: join(dir, "known_hosts") },
        publicKey: key.publicKey, publicKeyBlob, revokedPath: join(dir, "revoked") };
      await addOrderKey(agentSocket, lease.orderId, key.privateKey);
    }
    if (recovered) outcome = upgradeOutcome.parse(JSON.parse(recovered.toString()));
    else if (lease.execute && lease.confirmed && order && !signal.aborted) outcome = await applyUpgrade(options, lease, order, config, dir, audit, signal);
    else if (await Bun.file(join(dir, "switch-requested")).exists()) outcome = interrupted;
    else if (lease.execute) outcome = refused("ssh_unavailable");
  } catch {
    outcome = await Bun.file(join(dir, "switch-requested")).exists() ? interrupted : refused("ssh_unavailable");
  } finally {
    try {
      await atomicFile(resultPath, JSON.stringify(outcome));
    } finally {
      // 业务信号已取消时仍独立撤权。无法连通时由客户主机的定时任务兜底。
      if (order) {
        const access = await closeHostAccess(options, order, lease, audit).catch(() => undefined);
        if (access) cleanup = { ...cleanup, ...access };
      }
      try {
        const agentSocket = (await readPrivate(socketPath))?.toString();
        if (order && cleanup.publicKeyRemoved) await finishRevocation(order);
        else if (agentSocket) await removeIdentity(agentSocket);
        await files.eraseSsh();
        cleanup.localKeyErased = true;
      } catch {
        // 独立销毁密文密钥。报告保留本地 agent 清理的失败状态。
        await files.eraseSsh().catch(() => undefined);
      }
      const report = { ...outcome, cleanup, finishedAt: new Date().toISOString() };
      await atomicFile(reportPath, JSON.stringify(report));
      await atomicFile(join(dir, "upgrade-ssh-audit.json"), JSON.stringify(audit));
    }
  }
  return upgradeReport.parse(JSON.parse(await Bun.file(reportPath).text()));
}

export function upgradeWorker(options: Options) {
  return async (orderId?: string, shutdown?: AbortSignal, onClaimed?: () => void): Promise<boolean> => {
    shutdown?.throwIfAborted();
    const lease = await options.control.claimUpgrade(orderId);
    if (!lease) return false;
    onClaimed?.();
    const abort = new AbortController();
    const signal = shutdown ? AbortSignal.any([shutdown, abort.signal]) : abort.signal;
    let renewing: Promise<void> | undefined;
    const renew = () => renewing ??= options.control.renewUpgrade(lease.orderId, lease.leaseId, lease.execute && !signal.aborted)
      .then(ok => { if (!ok) abort.abort(); }, () => { abort.abort(); })
      .finally(() => { renewing = undefined; });
    const interval = setInterval(() => { void renew(); }, DELIVERY_LEASE_MS / 4);
    try {
      await renew();
      const report = await runUpgrade(options, lease, signal);
      if (!await options.control.finishUpgrade(lease.orderId, lease.leaseId, lease.offer.id, report)) {
        throw new DeliveryError("未提交升级报告，待交付服务重新领取预约。");
      }
      return true;
    } finally {
      clearInterval(interval);
      await renewing;
    }
  };
}
