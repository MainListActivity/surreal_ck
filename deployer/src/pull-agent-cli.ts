import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { pullAgentToken } from "@surreal-ck/shared/delivery-pull-agent";
import { z } from "zod";
import { sha256, upgradePlan } from "./bundle";
import { readPrivateFile } from "./private-state";
import { applyPulledUpgrade, createPullUpgradeClient, pollPullAgent } from "./pull-upgrade";
import { stateDir } from "./render";

const configDir = "/etc/surreal-ck-pull-upgrade";
const socketPath = "/run/sck-pull-upgrade-apply.sock";
const configSchema = z.strictObject({
  orderId: paddleTransactionId,
  controlOrigin: z.url(),
  releaseSource: z.url(),
  baselineSequence: z.number().int().nonnegative(),
  backupDestination: upgradePlan.shape.backupDestination,
  tls: upgradePlan.shape.tls,
});

async function triggerLocalExecutor(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    socket.once("error", reject);
    socket.setTimeout(2_000, () => socket.destroy(new Error("本机执行器不可用")));
    socket.once("connect", () => {
      // IPC 只是唤醒，执行器自行从控制面取得授权和清单。
      socket.end();
      socket.unref();
      resolve();
    });
  });
}

async function main() {
  process.umask(0o077);
  const command = process.argv[2];
  if (command === "--help" || command === undefined) {
    console.log("拉取式升级代理\n\npnpm --filter deployer pull-agent fingerprint\n由 systemd 启动 poll 或 apply。");
    return;
  }
  if (command === "fingerprint") {
    const fingerprints = await Promise.all(["agent-token", "poll-token"].map(async name => {
      const token = pullAgentToken.parse((await readPrivateFile(join(configDir, name), 128)).trim());
      return sha256(token);
    }));
    if (fingerprints[0] === fingerprints[1]) throw new Error("代理的轮询与执行凭证须独立生成");
    console.log(fingerprints.join(" "));
    return;
  }

  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (!credentials || (command !== "poll" && command !== "apply")) throw new Error("拉取代理配置无效");
  const token = pullAgentToken.parse((await Bun.file(join(credentials, command === "poll" ? "poll-token" : "agent-token")).text()).trim());
  const config = configSchema.parse(await Bun.file(join(configDir, "agent.json")).json());
  const publicKey = await Bun.file(join(configDir, "release-key.pem")).text();
  const control = createPullUpgradeClient({ origin: config.controlOrigin, orderId: config.orderId, token });
  const setup = { source: config.releaseSource, publicKey, control };
  if (command === "apply") {
    if (process.getuid?.() !== 0) throw new Error("本机升级需要已授权的 systemd 执行器");
    await applyPulledUpgrade({ ...setup, stateDir, backupDestination: config.backupDestination,
      tls: config.tls, baselineSequence: config.baselineSequence,
      control: { ...control, renew: async (leaseId, execute) => {
        const renewed = await control.renew(leaseId, execute);
        return renewed && (!execute || await lstat(socketPath).then(info => info.isSocket(), () => false));
      } },
    });
    return;
  }

  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  let delay = 15_000;
  let failed = false;
  try {
    while (!stop.signal.aborted) {
      try {
        await pollPullAgent({ ...setup, trigger: async () => {
          if (!stop.signal.aborted) await triggerLocalExecutor();
        } });
        delay = 15_000;
        failed = false;
      } catch {
        delay = Math.min(delay * 2, 60_000);
        if (!failed) console.error("升级代理连接暂不可用，稍后重试。");
        failed = true;
      }
      await pause(delay, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
  }
}

try {
  await main();
} catch {
  // 错误对象可能含请求或本地凭证，只输出固定消息。
  console.error("拉取式升级操作暂不可用，请核对服务配置、维护窗口和控制面状态。");
  process.exitCode = 1;
}
