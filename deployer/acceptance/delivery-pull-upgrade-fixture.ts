import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DELIVERY_ORDER_API, type DeliveryOrderView } from "@surreal-ck/shared/delivery-order";
import type { DeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { atomicFile } from "../src/atomic-file";
import { sha256 } from "../src/bundle";
import { output } from "../src/cloud/fixtures";
import type { LicenseIssuer } from "../src/license";
import { applyPulledUpgrade, createPullUpgradeClient, pollPullAgent } from "../src/pull-upgrade";
import { preparePullUpgrade } from "../src/upgrade";
import { writeUpgradeInputs } from "./delivery-upgrade-fixture";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

export async function runPullDryRun(input: {
  root: string; orderId: string; url: string; control: DeliveryControlClient;
  request: (path: string, method: string, body?: object) => Promise<Response>;
  issuer: LicenseIssuer; licenseKey: string; sshOpen: () => boolean;
}) {
  const { root, orderId, control, issuer, request } = input;
  const order = DELIVERY_ORDER_API + "/" + orderId;
  const customer = async (suffix: string, method: string, body?: object) =>
    (await request(order + suffix, method, body)).json() as Promise<DeliveryOrderView>;
  const agentToken = randomBytes(32).toString("hex");
  const pollToken = randomBytes(32).toString("hex");
  const registration = { fingerprint: sha256(agentToken), pollFingerprint: sha256(pollToken) };
  const enrolled = await customer("/upgrade/agent", "PUT", registration);
  check(enrolled.pullAgent?.enabled && !JSON.stringify(enrolled).includes(registration.fingerprint), "向导未启用代理或回显了凭证信息");

  const files = await writeUpgradeInputs(root, orderId, join(root, "inputs", orderId), false,
    { sequence: 2, expiresAt: iso(Date.now() + 3_600_000) });
  const offer = await preparePullUpgrade({ orderId, planFile: files.planFile, releaseKeyFile: files.keyFile, control });
  const stateDir = join(root, "pull-host");
  await mkdir(join(stateDir, "config"), { recursive: true, mode: 0o700 });
  const license = await issuer.issue(orderId);
  await Promise.all([
    atomicFile(join(stateDir, "server.env"), "SELF_HOST_LICENSE_ID=" + license.licenseId + "\n"),
    atomicFile(join(stateDir, "config", "license.json"), await Bun.file(license.licenseFile).text()),
    atomicFile(join(stateDir, "config", "license-key.pem"), input.licenseKey),
  ]);

  const source = "https://releases.example.test/self-host/";
  const origin = "https://control.example.test";
  const feed = {
    source, publicKey: await Bun.file(files.keyFile).text(),
    fetch: async (url: URL, init: RequestInit) => {
      const prefix = source + offer.manifest.slice(7) + "/";
      const name = url.href.slice(prefix.length);
      check(url.href.startsWith(prefix) && (name === "release.json" || name === "web.tar.gz")
        && init.redirect === "error" && !new Headers(init.headers).has("Authorization"), "发布源收到越界路径或代理凭证");
      return new Response(Bun.file(join(files.dir, name)));
    },
  };
  const client = (token: string) => createPullUpgradeClient({ origin, orderId, token,
    fetch: (url, init) => fetch(new URL(url.pathname, input.url), init),
  });
  const poller = client(pollToken);
  const executor = client(agentToken);
  const start = Date.now() + 3_000;
  const window = { startsAt: iso(start), endsAt: iso(start + 20 * 60_000) };
  check((await customer("/upgrade/book", "POST", { id: offer.id, manifest: offer.manifest, window })).upgrade?.state === "scheduled",
    "拉取式预约未进入客户确认的窗口");
  let wakes = 0;
  const poll = () => pollPullAgent({ ...feed, control: poller, trigger: async () => { wakes++; } });
  await poll();
  check(wakes === 0 && await executor.claim() === null, "窗口外不能唤醒或领取升级");
  await Bun.sleep(Math.max(0, Date.parse(window.startsAt) - Date.now() + 100));
  check(await poller.claim() === null && await control.claimUpgrade(orderId) === null, "轮询凭证及 SSH 通道均不能领取该预约");
  await poll();
  check(Number(wakes) === 1, "已确认窗口内应唤醒本机执行器");

  const report = await applyPulledUpgrade({ ...feed, control: executor, stateDir, baselineSequence: 1,
    backupDestination: "fixture:" + output.bucket.name, tls: "internal",
    runStack: async script => {
      check(script.includes("transport='pull'") && script.includes("target_sequence='2'") && script.includes(files.configDigest)
        && script.includes("admin_login_failed") && await Bun.file(join(stateDir, "upgrades", offer.id, "artifacts", "web.tar.gz")).exists(),
      "执行器未交付已验证的目标和共享升级脚本");
      return { status: "upgraded", backup: { object: "sck-upgrade-" + offer.id + ".tar.cms", digest: sha256("fake snapshot"), verifiedAt: iso(Date.now()) } };
    },
  });
  const view = await customer("", "GET");
  const agent = view.pullAgent;
  check(report && agent?.heartbeatAt && agent.lastPull?.result === "verified" && agent.lastReceipt?.id === offer.id
    && agent.lastReceipt.report.backup?.digest === report.backup?.digest && view.upgrade?.state === "upgraded", "控制面漏记心跳、拉取或升级回执");
  const sshOffer = { id: crypto.randomUUID(), manifest: sha256("other manifest"), release: offer.release, appDomain: offer.appDomain,
    access: { source: "203.0.113.8/32", user: "ubuntu", key: "A".repeat(68) } };
  check(await control.offerUpgrade(orderId, sshOffer).then(() => false, () => true), "同一窗口不能替换升级通道");
  const disabled = await customer("/upgrade/agent", "DELETE");
  check(disabled.pullAgent?.enabled === false && await poller.pulse().then(() => false, () => true) && !input.sshOpen(), "停用后代理仍能连接或 SSH 已开放");
  console.log(JSON.stringify({ scenario: "pull", event: "result", state: view.upgrade.state, heartbeat: true,
    lastPull: agent.lastPull.result, receipt: agent.lastReceipt.report.status, disabled: true, sshOpen: false }));
}
