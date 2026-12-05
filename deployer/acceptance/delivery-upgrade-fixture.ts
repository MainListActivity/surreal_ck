import { generateKeyPairSync, sign } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DELIVERY_ORDER_API, type DeliveryOrderView } from "@surreal-ck/shared/delivery-order";
import { upgradeReport } from "@surreal-ck/shared/delivery-upgrade";
import type { UpgradeReport } from "@surreal-ck/shared/delivery-upgrade";
import { createDeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { atomicFile } from "../src/atomic-file";
import { sha256, verifyRelease } from "../src/bundle";
import { output, clouds } from "../src/cloud/fixtures";
import { sshCloudHost } from "../src/cloud/host";
import { cloudIdentity } from "../src/cloud/identity";
import { CloudOrderFiles, privateDirectory } from "../src/cloud/local";
import { generateLicenseKey, LicenseIssuer } from "../src/license";
import type { executeSsh } from "../src/ssh";
import { prepareUpgrade, upgradeWorker } from "../src/upgrade";
import { fakeSshHost, writeHostInputs } from "./delivery-dry-run-host";

export async function writeUpgradeInputs(root: string, orderId: string, initial: string, corruptDigest = false,
  pull?: { sequence: number; expiresAt: string },
  migration: "none" | "schema" | "data-format" = "none",
) {
  const dir = await privateDirectory(join(root, "target"));
  const keyFile = join(dir, "release-key.pem");
  const planFile = join(dir, "plan.json");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const release = verifyRelease(await Bun.file(join(initial, "bundle", "release.json")).json(), await Bun.file(join(initial, "release-key.pem")).text());
  const from = { server: release.images.server.configDigest, surrealdb: release.images.surrealdb.configDigest };
  const configDigest = sha256("upgraded server");
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: configDigest }, layers: [] }));
  const target = {
    ...release, ...(pull ? { pull } : {}),
    upgrade: { name: "dry-run-next", publishedAt: new Date().toISOString().slice(0, 10), migration, from,
      ...(migration === "none" ? {} : { recoveryGuide: "https://release.example.test/recovery" }) },
    images: { ...release.images, server: {
      ...release.images.server, manifest: manifest.toString("base64url"), configDigest,
      manifestDigest: corruptDigest ? sha256("invalid") : sha256(manifest),
    } },
  };
  const payload = Buffer.from(JSON.stringify(target));
  await Promise.all([
    atomicFile(keyFile, publicKey.export({ type: "spki", format: "pem" }).toString()),
    atomicFile(planFile, JSON.stringify({ orderId, bundleDirectory: ".", backupDestination: "fixture:" + output.bucket.name, tls: "internal" })),
    atomicFile(join(dir, "release.json"), JSON.stringify({
      payload: payload.toString("base64url"), signature: sign(null, payload, privateKey).toString("base64url"),
    })),
    atomicFile(join(dir, "web.tar.gz"), new Uint8Array(await Bun.file(join(initial, "bundle", "web.tar.gz")).arrayBuffer())),
  ]);
  return { dir, keyFile, planFile, from, configDigest };
}

function expectFixture(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

async function dryRun(root: string, agentSocket: string, url: string, token: string, orderId: string) {
  const control = createDeliveryControlClient({ baseUrl: url, token });
  const customer = async (suffix = "", body?: object): Promise<DeliveryOrderView> => {
    const response = await fetch(new URL(DELIVERY_ORDER_API + "/" + orderId + suffix, url), {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { "X-Test-User": "user-a", "Content-Type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    expectFixture(response.ok, `向导返回 ${response.status} ${suffix}`);
    return response.json() as Promise<DeliveryOrderView>;
  };
  const licenseKey = await generateLicenseKey(root);
  const issuer = new LicenseIssuer(root, control);
  const inputRoot = join(root, "inputs");
  const files = new CloudOrderFiles(root, orderId);
  const orderDir = await files.directory();
  await writeHostInputs(inputRoot, orderId, licenseKey);
  const host = fakeSshHost({ orderId, orderDir, agentSocket, failInstall: false, sshOpen: () => true });
  host.authorize((await files.sshKey()).publicKey);
  const installer = sshCloudHost(inputRoot, issuer, await cloudIdentity(root, {}), { execute: host.execute, agentSocket });
  const signal = new AbortController().signal;
  const target = {
    files, output, readConsole: host.console, signal, renewLease: async () => true,
    lease: { orderId, stage: "deploying" as const, cloud: clouds.aws,
      leaseId: crypto.randomUUID(), credentialId: crypto.randomUUID(), checkpoint: 0, resources: [] },
  };
  await installer.install(target);
  await installer.revoke(target);
  await files.eraseSsh();
  expectFixture(host.licenseInstalled && !host.keyPresent, "假主机首装必须完成并撤权");

  const release = await writeUpgradeInputs(root, orderId, join(inputRoot, orderId));
  const offer = await prepareUpgrade({
    orderId, stateDir: root, planFile: release.planFile, releaseKeyFile: release.keyFile,
    host: output.public_ip, user: output.ssh_user, knownHostsFile: join(orderDir, "known_hosts"),
    source: "203.0.113.8/32", control,
  });
  const windowStart = Math.floor(Date.now() / 1000) * 1000 + 4_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  const window = { startsAt: iso(windowStart), endsAt: iso(windowStart + 20 * 60_000) };
  expectFixture((await customer("/upgrade/book", { id: offer.id, manifest: offer.manifest, window })).upgrade?.state === "awaiting_access",
    "预约窗口未保存");
  expectFixture(await control.claimUpgrade(orderId) === null, "重新授权前不能领取");
  let keyPresent = true, portOpen = true;
  const events: string[] = [];
  const upgradedOrderDir = await new CloudOrderFiles(join(root, "upgrades", offer.id), orderId).directory();
  const execute: typeof executeSsh = async (args, script) => {
    const hasIdentity = await Bun.spawn(["ssh-add", "-T", join(upgradedOrderDir, "id_ed25519.pub")], {
      env: { PATH: process.env.PATH, SSH_AUTH_SOCK: agentSocket }, stdout: "ignore", stderr: "ignore",
    }).exited;
    if (!keyPresent || !portOpen || hasIdentity !== 0 || args[args.indexOf("--") + 1] !== output.public_ip
      || !args.includes("StrictHostKeyChecking=yes")
      || await Bun.file(join(upgradedOrderDir, "known_hosts")).text() !== await Bun.file(join(orderDir, "known_hosts")).text()) {
      return { result: "ssh-failed" };
    }
    if (args.at(-4) === "'check'") return { result: "completed", output: "SCK_ARTIFACT_V1 missing\n" };
    if (args.at(-4) === "'receive'") {
      expectFixture(typeof script !== "string" && sha256(new Uint8Array(await script.arrayBuffer())) === args.at(-1)?.slice(1, -1), "Web 包摘要不匹配");
      events.push("artifact");
      return { result: "completed", output: "SCK_ARTIFACT_V1 present\n" };
    }
    if (args.includes("'close-report'")) {
      expectFixture(args.at(-1) === "'" + offer.access.key + "'", "只清理本次预约的授权");
      keyPresent = false;
      events.push("revoke-key");
      portOpen = false;
      events.push("close-22");
      return { result: "completed", output: "SCK_UPGRADE_ACCESS_V1 true true\n" };
    }
    expectFixture(typeof script === "string" && script.includes(release.configDigest) && script.includes(release.from.server)
      && script.includes(offer.id) && script.includes("rclone") && script.includes("admin_login_failed"), "未下发已签名版本和升级检查");
    events.push("verified-backup", "switch-images", "health", "administrator");
    const result = {
      status: "upgraded", backup: { object: `sck-upgrade-${offer.id}.tar.cms`, digest: sha256("snapshot"), verifiedAt: iso(windowStart) },
    };
    return { result: "completed", output: "SCK_UPGRADE_V1 " + JSON.stringify(result) + "\n" };
  };
  expectFixture((await customer("/upgrade/confirm", { id: offer.id, window })).upgrade?.state === "scheduled", "临时授予确认未保存");
  expectFixture(await control.claimUpgrade(orderId) === null, "窗口前不能领取");
  await Bun.sleep(Math.max(0, windowStart - Date.now() + 100));
  const run = upgradeWorker({ stateDir: root, control, licenseIssuer: issuer, execute, agentSocket });
  expectFixture(await run(orderId), "升级阶段没有提交结果");
  expectFixture(!await run(orderId) && !keyPresent && !portOpen, "终态不得重复领取，且必须关闭访问");
  const actual = (await customer()).upgrade;
  const report = upgradeReport.safeParse(actual?.report).data;
  expectFixture(actual?.state === "upgraded" && report?.cleanup.localKeyErased, "订单未持久化升级及撤权结果");
  expectFixture(!await Bun.file(join(upgradedOrderDir, "ssh.key")).exists(), "升级密钥未销毁");
  return { report, events } satisfies { report: UpgradeReport; events: string[] };
}

if (import.meta.main) {
  const [url, orderId] = process.argv.slice(2);
  const token = process.env.DELIVERY_FIXTURE_TOKEN;
  expectFixture(url && new URL(url).hostname === "127.0.0.1" && orderId && token, "请通过本机集成测试运行升级夹具");
  const root = await mkdtemp("/tmp/sck-upgrade-");
  const socket = join(root, "agent");
  const agent = Bun.spawn(["ssh-agent", "-D", "-a", socket], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await lstat(socket).then(info => info.isSocket(), () => false)) break;
      await Bun.sleep(10);
    }
    console.log(JSON.stringify(await dryRun(root, socket, url, token, orderId)));
  } finally {
    agent.kill("SIGTERM");
    await agent.exited;
    await rm(root, { recursive: true, force: true });
  }
}
