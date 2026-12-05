import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { releaseDigest, upgradeId } from "@surreal-ck/shared/delivery-upgrade";
import { configuredDeliveryControl, LicenseIssuer } from "./license";
import { DeliveryError } from "./ssh";
import { preparePullUpgrade, prepareUpgrade, upgradeWorker } from "./upgrade";

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, order: { type: "string" }, "state-dir": { type: "string" },
    prepare: { type: "boolean" }, pull: { type: "boolean" }, plan: { type: "string" }, "release-key": { type: "string" },
    host: { type: "string" }, user: { type: "string" }, "known-hosts": { type: "string" },
    "upgrade-id": { type: "string" }, "confirm-recovery": { type: "string" }, "backup-digest": { type: "string" },
  } });
  if (values.help) {
    console.log(`自部署维护窗口升级
pnpm --filter deployer upgrade --order ID --prepare --plan PLAN --release-key PEM --host HOST --user USER --known-hosts FILE
pnpm --filter deployer upgrade --order ID --prepare --pull --plan PLAN --release-key PEM
pnpm --filter deployer upgrade --order ID
pnpm --filter deployer upgrade --order ID --confirm-recovery UPGRADE_ID [--backup-digest SHA256]

通用选项为 --state-dir PATH。用 --upgrade-id UUID 重试发布相同预约。`);
    return;
  }
  const orderId = paddleTransactionId.parse(values.order);
  const stateDir = values["state-dir"] ?? process.env.DELIVERY_STATE_DIR ?? join(homedir(), ".local", "state", "surreal-ck", "deployer");
  const control = configuredDeliveryControl();
  if (values.prepare) {
    const { host, user, plan, "release-key": releaseKeyFile, "known-hosts": knownHostsFile } = values;
    if (!plan || !releaseKeyFile || values["confirm-recovery"]) throw new DeliveryError("准备升级须指定计划和签名公钥。");
    if (values.pull) {
      if (host || user || knownHostsFile) throw new DeliveryError("拉取预约只需要发布包及签名公钥。");
      const prepared = await preparePullUpgrade({ orderId, planFile: plan, releaseKeyFile, id: values["upgrade-id"], control });
      console.log(JSON.stringify(prepared));
      return;
    }
    const source = process.env.DELIVERY_SSH_CIDR;
    if (!host || !user || !knownHostsFile || !source) {
      throw new DeliveryError("SSH 升级须指定主机与账号、known_hosts，并配置 DELIVERY_SSH_CIDR。");
    }
    const offer = await prepareUpgrade({ stateDir, orderId, id: values["upgrade-id"], planFile: plan, releaseKeyFile,
      host, user, knownHostsFile, source, control });
    console.log(JSON.stringify(offer));
  } else if (values["confirm-recovery"]) {
    // 操作人按签名发布手册完成并验收快照恢复后，用精确的预约和备份摘要确认。
    const id = upgradeId.parse(values["confirm-recovery"]);
    const digest = releaseDigest.optional().parse(values["backup-digest"]);
    console.log(JSON.stringify(await control.confirmUpgradeRecovery(orderId, id, digest)));
  } else {
    const run = upgradeWorker({ stateDir, control, licenseIssuer: new LicenseIssuer(stateDir, control) });
    console.log(await run(orderId) ? "升级结果已提交，详见交付向导及私有升级报告。" : "当前没有可领取的维护预约。");
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof DeliveryError ? error.message : "升级操作失败，请核对订单、维护窗口和交付服务私有输入。");
  process.exitCode = 1;
}
