import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type UpgradeLease, type UpgradeReport } from "@surreal-ck/shared/delivery-upgrade";
import { writeHostInputs } from "../acceptance/delivery-dry-run-host";
import { writeUpgradeInputs } from "../acceptance/delivery-upgrade-fixture";
import { addOrderKey, orderPublicKey } from "./agent";
import { orderId, output } from "./cloud/fixtures";
import { CloudOrderFiles } from "./cloud/local";
import { generateLicenseKey, LicenseIssuer } from "./license";
import type { executeSsh } from "./ssh";
import { prepareUpgrade, upgradeWorker } from "./upgrade";

const isoSecond = (at: number) => new Date(Math.floor(at / 1_000) * 1_000).toISOString().replace(".000Z", "Z");

async function scenario(fault: "license" | "signature" | "digest" | "archive" | "cleanup" | "expired") {
  const root = await mkdtemp("/tmp/sck-upgrade-test-");
  const socket = join(root, "agent");
  const agent = Bun.spawn(["ssh-agent", "-D", "-a", socket], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await lstat(socket).then(info => info.isSocket(), () => false)) break;
      await Bun.sleep(10);
    }
    const releaseKey = await generateLicenseKey(root);
    const inputs = join(root, "inputs");
    await writeHostInputs(inputs, orderId, releaseKey);
    const { dir, keyFile, planFile } = await writeUpgradeInputs(root, orderId, join(inputs, orderId), fault === "digest");
    const hostKey = orderPublicKey(generateKeyPairSync("ed25519").privateKey, orderId).split(" ").slice(0, 2).join(" ");
    const knownHostsFile = join(root, "known_hosts");
    await writeFile(knownHostsFile, `${output.public_ip} ${hostKey}\n`);
    const prepared = prepareUpgrade({
      orderId, stateDir: root, planFile, releaseKeyFile: keyFile,
      host: output.public_ip, user: output.ssh_user, knownHostsFile, source: "203.0.113.8/32",
      control: { offerUpgrade: async (_orderId, offer) => ({ ...offer, state: "offered" }) },
    });
    if (fault === "digest") {
      await expect(prepared).rejects.toThrow("镜像 manifest");
      return;
    }
    const { id, release, manifest, appDomain, access } = await prepared;
    if (fault === "signature") {
      const path = join(dir, "release.json");
      const envelope = JSON.parse(await Bun.file(path).text()) as { payload: string; signature: string };
      await writeFile(path, JSON.stringify({ ...envelope, signature: Buffer.alloc(64).toString("base64url") }));
    }
    if (fault === "archive") await writeFile(join(dir, "web.tar.gz"), "incorrect web bytes");
    const now = Date.now();
    const files = new CloudOrderFiles(join(root, "upgrades", id), orderId);
    const keyDir = await files.directory();
    const expired = fault === "expired";
    if (expired) {
      await writeFile(join(keyDir, "agent-socket"), socket, { mode: 0o600 });
      await addOrderKey(socket, orderId, (await files.sshKey()).privateKey);
    }
    const lease: UpgradeLease = {
      orderId, leaseId: crypto.randomUUID(), offer: { id, release, manifest, appDomain, access },
      window: { startsAt: isoSecond(now - 60_000), endsAt: isoSecond(expired ? now - 1_000 : now + 1_200_000) },
      execute: !expired, confirmed: true,
    };
    const events: string[] = [];
    const execute: typeof executeSsh = async args => {
      if (args.includes("'close-report'")) {
        events.push("remove-key", "close-22");
        return { result: "completed", output: `SCK_UPGRADE_ACCESS_V1 ${fault === "cleanup" ? "false" : "true"} true\n` };
      }
      events.push("stage-images");
      return { result: "command-failed" };
    };
    const paidAt = fault === "license" ? "2024-01-01T00:00:00.000Z" : new Date(now).toISOString();
    const licenseIssuer = new LicenseIssuer(root, {
      licensePayment: async () => ({
        orderId, environment: "sandbox", licensee: "ctm_" + "a".repeat(26),
        paidAt,
      }),
    });
    let report: UpgradeReport | undefined;
    const run = upgradeWorker({
      stateDir: root, agentSocket: socket, execute, licenseIssuer,
      control: {
        claimUpgrade: async () => lease, renewUpgrade: async () => true,
        finishUpgrade: async (_order, _lease, _id, result) => { report = result; return true; },
      },
    });
    expect(await run(orderId)).toBeTrue();
    expect(await Bun.file(join(keyDir, "ssh.key")).exists()).toBeFalse();
    expect(await Bun.file(join(keyDir, "ssh-key.enc")).exists()).toBeFalse();
    expect(Bun.spawnSync(["ssh-add", "-l"], { env: { PATH: process.env.PATH, SSH_AUTH_SOCK: socket }, stderr: "ignore" }).exitCode).toBe(1);
    expect(report).toBeDefined();
    return { report, events };
  } finally {
    agent.kill("SIGTERM");
    await agent.exited;
    await rm(root, { recursive: true, force: true });
  }
}

test("许可证升级截止日早于目标发布日期时拒绝，仍执行 SSH 收尾", async () => {
  expect(await scenario("license")).toEqual({
    report: expect.objectContaining({ status: "refused", reason: "license_ineligible",
      cleanup: { publicKeyRemoved: true, port22Closed: true, localKeyErased: true } }),
    events: ["remove-key", "close-22"],
  });
});

test("预约后发布签名被替换时拒绝，仍执行 SSH 收尾", async () => {
  expect(await scenario("signature")).toMatchObject({
    report: { status: "refused", reason: "release_invalid", cleanup: { publicKeyRemoved: true, port22Closed: true } },
    events: ["remove-key", "close-22"],
  });
});

test("签名正确的清单中的 OCI manifest digest 不符时拒绝发布预约", async () => {
  await scenario("digest");
});

test("发布附件摘要不符时拒绝传输，仍执行 SSH 收尾", async () => {
  expect(await scenario("archive")).toMatchObject({
    report: { status: "refused", reason: "image_mismatch", cleanup: { publicKeyRemoved: true, port22Closed: true } },
    events: ["remove-key", "close-22"],
  });
});

test("公钥回读失败仍记录端口关闭并销毁本地身份", async () => {
  expect(await scenario("cleanup")).toMatchObject({
    report: { status: "refused", cleanup: { publicKeyRemoved: false, port22Closed: true, localKeyErased: true } },
    events: ["stage-images", "remove-key", "close-22"],
  });
});

test("窗口到期后回收上次运行遗留的 agent 身份，跳过 SSH", async () => {
  expect(await scenario("expired")).toMatchObject({
    report: { status: "expired", reason: "window_closed", cleanup: { localKeyErased: true } },
    events: [],
  });
});
