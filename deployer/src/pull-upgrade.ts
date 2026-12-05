import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DELIVERY_LEASE_MS } from "@surreal-ck/shared/delivery-order";
import { DELIVERY_PULL_AGENT_API, pullAgentPulse, pullAgentToken, type PullAgentCheck } from "@surreal-ck/shared/delivery-pull-agent";
import {
  inMaintenanceWindow, pullUpgradeLease, pullUpgradeReport, releaseDigest, upgradeOutcome,
  type PullUpgradeLease, type PullUpgradeReport, type UpgradeOutcome,
} from "@surreal-ck/shared/delivery-upgrade";
import { verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";
import { z } from "zod";
import { atomicFile } from "./atomic-file";
import { sha256, verifyUpgradeRelease, type UpgradePlan } from "./bundle";
import { privateDirectory, readPrivate } from "./cloud/local";
import { sha256File } from "./host-ssh";
import { parseUpgradeOutcome, publicUpgradeRelease, upgradeProgram } from "./upgrade-program";

type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("需要可信 HTTPS 地址");
  return url;
}

async function streamBody(response: Response, maxBytes: number, write: (bytes: Uint8Array) => void | Promise<void>) {
  if (!response.ok || !response.body) throw new Error("拉取暂不可用");
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      received += value.byteLength;
      if (received > maxBytes) throw new Error("响应体超出上限");
      await write(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function readText(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  await streamBody(response, maxBytes, bytes => { chunks.push(bytes); });
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export function createPullUpgradeClient(input: { origin: string; orderId: string; token: string; fetch?: Fetch }) {
  const base = httpsUrl(input.origin);
  const token = pullAgentToken.parse(input.token);
  const path = `${DELIVERY_PULL_AGENT_API}/${encodeURIComponent(input.orderId)}`;
  async function send<T>(action: string, data: object, schema: z.ZodType<T>) {
    const response = await (input.fetch ?? fetch)(new URL(`${path}/${action}`, base), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(data), redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    return schema.parse(JSON.parse(await readText(response, 16 * 1024)));
  }
  return {
    pulse: (check?: PullAgentCheck) => send("pulse", { check }, pullAgentPulse),
    claim: async () => (await send("claim", {}, z.strictObject({ lease: pullUpgradeLease.nullable() }))).lease,
    renew: async (leaseId: string, execute: boolean) =>
      (await send("renew", { leaseId, execute }, z.strictObject({ renewed: z.boolean() }))).renewed,
    finish: async (lease: PullUpgradeLease, report: PullUpgradeReport) =>
      (await send("checkpoint", { leaseId: lease.leaseId, id: lease.offer.id, report }, z.strictObject({ saved: z.boolean() }))).saved,
  };
}

export type PullUpgradeClient = ReturnType<typeof createPullUpgradeClient>;
type Feed = { source: string; publicKey: string; fetch?: Fetch };

class ReleaseRefused extends Error {
  constructor(readonly reason: "release_invalid" | "release_expired" | "image_mismatch") { super(reason); }
}

function artifactUrl(source: string, manifest: string, name: string) {
  const location = httpsUrl(source);
  location.pathname = location.pathname.replace(/\/?$/u, "/") + releaseDigest.parse(manifest).slice(7) + "/" + name;
  return location;
}

export async function fetchPullUpgrade(input: Feed & { manifest: string }) {
  const response = await (input.fetch ?? fetch)(artifactUrl(input.source, input.manifest, "release.json"), {
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const raw = await readText(response, 1024 * 1024);
  let target: ReturnType<typeof verifyUpgradeRelease>;
  try {
    if (sha256(raw) !== input.manifest) throw new Error();
    target = verifyUpgradeRelease(raw, input.publicKey);
    if (!target.release.pull) throw new Error();
  } catch {
    throw new ReleaseRefused("release_invalid");
  }
  if (Date.parse(target.release.pull.expiresAt) <= Date.now()) throw new ReleaseRefused("release_expired");
  return { ...target, tracking: target.release.pull };
}

export async function pollPullAgent(input: Feed & {
  control: Pick<PullUpgradeClient, "pulse">;
  trigger: () => Promise<void>;
}) {
  const { offer, ready } = await input.control.pulse();
  if (!offer) return;
  const result = await fetchPullUpgrade({ ...input, manifest: offer.manifest })
    .then(() => "verified" as const, error => error instanceof ReleaseRefused && error.reason !== "image_mismatch" ? error.reason : "unavailable" as const);
  await input.control.pulse({ id: offer.id, manifest: offer.manifest, result });
  if (ready) await input.trigger();
}

async function downloadArtifact(input: Feed & { manifest: string; name: string; path: string; digest: string; deadline: number }) {
  if (await Bun.file(input.path).exists() && await sha256File(input.path) === input.digest) return;
  const left = input.deadline - Date.now();
  if (left <= 0) throw new Error("窗口结束");
  const response = await (input.fetch ?? fetch)(artifactUrl(input.source, input.manifest, input.name), {
    redirect: "error", signal: AbortSignal.timeout(Math.min(left, 60 * 60_000)),
  });
  const temporary = input.path + "." + crypto.randomUUID() + ".part";
  try {
    const file = await open(temporary, "wx", 0o600);
    const hash = new Bun.CryptoHasher("sha256");
    try {
      const maxBytes = input.name === "web.tar.gz" ? 128 * 1024 ** 2 : 8 * 1024 ** 3;
      await streamBody(response, maxBytes, async bytes => {
        hash.update(bytes);
        await file.writeFile(bytes);
      });
      await file.sync();
    } finally {
      await file.close();
    }
    if (`sha256:${hash.digest("hex")}` !== input.digest) throw new ReleaseRefused("image_mismatch");
    await rename(temporary, input.path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function runLocalUpgradeStack(script: string) {
  const child = Bun.spawn(["/bin/bash", "--noprofile", "--norc", "-s"], {
    stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "ignore",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root" },
  });
  const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return status === 0 ? parseUpgradeOutcome(stdout) : undefined;
}

type Executor = Feed & Pick<UpgradePlan, "backupDestination" | "tls"> & {
  stateDir: string;
  baselineSequence: number;
  control: Omit<PullUpgradeClient, "pulse">;
  runStack?: typeof runLocalUpgradeStack;
};

const interrupted: UpgradeOutcome = { status: "manual_confirmation", reason: "interrupted" };
const expired: UpgradeOutcome = { status: "expired", reason: "window_closed" };
const refused = (reason: NonNullable<UpgradeOutcome["reason"]>): UpgradeOutcome => ({ status: "refused", reason });

async function readHostOutcome(directory: string): Promise<UpgradeOutcome> {
  const read = (path: string) => Bun.file(join(directory, path)).json().catch(() => undefined);
  const result = upgradeOutcome.safeParse(await read("result.json")).data;
  if (result) return result;
  const [backup, previousImages] = await Promise.all([read("backup.json"), read("previous/image-ids.json")]);
  return upgradeOutcome.safeParse({ ...interrupted, backup, previousImages }).data ?? interrupted;
}

async function localLicense(stateDir: string, publicKey: string, publishedAt: string) {
  const configuration = await Bun.file(join(stateDir, "server.env")).text();
  const id = /^SELF_HOST_LICENSE_ID=([A-Za-z0-9_-]{1,128})$/mu.exec(configuration)?.[1];
  if (!id) return;
  const text = await Bun.file(join(stateDir, "config", "license.json")).text();
  const installedKey = await Bun.file(join(stateDir, "config", "license-key.pem")).text();
  const signed = JSON.parse(text);
  const license = verifySelfHostedLicense(signed, installedKey, id);
  verifySelfHostedLicense(signed, publicKey, id);
  if (license.updates_until >= publishedAt) return { id, text };
}

async function attempt(input: Executor, lease: PullUpgradeLease, directory: string, renew: () => Promise<boolean>): Promise<UpgradeOutcome> {
  const { window, offer } = lease;
  if (await Bun.file(join(directory, "pull-started")).exists()) return readHostOutcome(directory);
  if (!lease.execute || !lease.confirmed || !inMaintenanceWindow(window, Date.now())) return expired;

  try {
    const target = await fetchPullUpgrade({ ...input, manifest: offer.manifest });
    if (target.release.appDomain !== offer.appDomain
      || JSON.stringify(publicUpgradeRelease(target.metadata)) !== JSON.stringify(offer.release)) return refused("release_invalid");
    const sequenceFile = Bun.file(join(input.stateDir, "release-sequence"));
    const installedSequence = await sequenceFile.exists() ? z.coerce.number().int().positive().parse((await sequenceFile.text()).trim()) : 0;
    if (target.tracking.sequence <= Math.max(input.baselineSequence, installedSequence)) return refused("downgrade");
    const license = await localLicense(input.stateDir, target.release.licensePublicKey, target.metadata.publishedAt).catch(() => undefined);
    if (!license) return refused("license_ineligible");

    const artifactDir = await privateDirectory(join(directory, "artifacts"));
    // 剩余时间由主机再校验，提前预留冷快照、验收和恢复时段。
    const deadline = Math.min(Date.parse(window.endsAt) - 480_000, Date.parse(target.tracking.expiresAt));
    if (Date.now() >= deadline) return refused("window_closed");
    const files = [{ name: "web.tar.gz", digest: target.release.webDigest },
      ...offer.archives.map(name => ({ name: `${name}.tar`, digest: target.release.images[name].archiveDigest }))];
    for (const { name, digest } of files) {
      if (!digest) return refused("release_invalid");
      await downloadArtifact({ ...input, manifest: offer.manifest, name, path: join(artifactDir, name), digest, deadline });
    }
    if (!inMaintenanceWindow(window, Date.now())) return expired;
    if (Date.parse(target.tracking.expiresAt) <= Date.now()) return refused("release_expired");
    const script = await upgradeProgram({ lease, target, plan: { ...input, archiveImages: offer.archives }, license,
      baselineSequence: input.baselineSequence });
    // 切换前重新验证付款、客户授权和租约。确认后由本地脚本完成恢复或生成回执。
    if (!await renew()) throw new Error("升级租约不可用");
    await atomicFile(join(directory, "pull-started"), offer.manifest);
    return await (input.runStack ?? runLocalUpgradeStack)(script).catch(() => undefined) ?? readHostOutcome(directory);
  } catch (error) {
    if (error instanceof ReleaseRefused) return refused(error.reason);
    throw error;
  }
}

export async function applyPulledUpgrade(input: Executor): Promise<PullUpgradeReport | undefined> {
  const lease = await input.control.claim();
  if (!lease) return;
  const directory = await privateDirectory(join(input.stateDir, "upgrades", lease.offer.id));
  const path = join(directory, "pull-report.json");
  let renewing: Promise<boolean> | undefined;
  const renew = (execute: boolean) => renewing ??= input.control.renew(lease.leaseId, execute).finally(() => { renewing = undefined; });
  // 更新租约失败时不干预已启动的本机回滚。连接恢复后，按同一预约重领并提交回执。
  const interval = setInterval(() => { void renew(false).catch(() => undefined); }, DELIVERY_LEASE_MS / 4);
  try {
    const saved = await readPrivate(path);
    const report = saved
      ? pullUpgradeReport.parse(JSON.parse(saved.toString()))
      : { ...await attempt(input, lease, directory, async () => {
          // 等待并发的续约结束，再以执行权限重新检查。
          await renewing?.catch(() => false);
          return renew(true);
        }), finishedAt: new Date().toISOString() };
    if (!saved) await atomicFile(path, JSON.stringify(report));
    if (!await input.control.finish(lease, report)) throw new Error("升级回执待重新提交");
    return report;
  } finally {
    clearInterval(interval);
    await renewing?.catch(() => false);
  }
}
