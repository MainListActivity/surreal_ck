import { dirname, join } from "node:path";
import { atomicFile } from "./atomic-file";
import { readBundle, type CloudBundleBinding } from "./bundle";
import { hostScript as script, rootShell, stageArtifacts } from "./host-ssh";
import type { IdentityProvisioningAdapter } from "./identity";
import type { LicenseIssuer } from "./license";
import type { Order } from "./order";
import { parsePreflight, preflightScript } from "./preflight";
import { deploymentBinding, hostPrelude, installPrelude, type Deployment } from "./render";
import { DeliveryError, runSsh, type executeSsh, type SshAudit } from "./ssh";

export type DeliveryReport = Readonly<{
  orderId: string;
  status: "installed";
  appUrl: string;
  handoff: { status: "handed-off"; reference: string };
  backup: { destination: string; scheduleUtc: string };
}>;

type Progress = { steps: Record<string, string> };

export async function deliver(input: {
  order: Order;
  orderId: string;
  planFile: string;
  releaseKeyFile: string;
  identity: IdentityProvisioningAdapter;
  licenseIssuer?: Pick<LicenseIssuer, "issue">;
  audit: SshAudit[];
  signal?: AbortSignal;
  cloud?: CloudBundleBinding;
}, execute?: typeof executeSsh): Promise<DeliveryReport> {
  const { order, orderId, audit, signal } = input;
  const bundle = await readBundle(input.planFile, input.releaseKeyFile, orderId, {
    cloud: input.cloud, licenseIssuer: input.licenseIssuer,
  });
  const { plan, release } = bundle;
  const orderDir = dirname(order.revokedPath);
  const progressPath = join(orderDir, "progress.json");
  const progressFile = Bun.file(progressPath);
  const progress: Progress = await progressFile.exists() ? await progressFile.json() as Progress : { steps: {} };
  const checkpoint = async (step: string) => {
    progress.steps[step] = new Date().toISOString();
    await atomicFile(progressPath, JSON.stringify(progress));
  };

  const preflight = await runSsh({ target: order.target, step: "host-preflight", script: await preflightScript.text(), parse: parsePreflight, audit, signal }, execute);
  if (preflight.status !== "ready") throw new DeliveryError(`主机未通过预检。${preflight.reason}`);
  if (preflight.arch !== release.architecture) throw new DeliveryError("主机 CPU 架构与发布包不一致。");
  await checkpoint("preflight");

  const identity = await input.identity.resolve({ orderId, appDomain: release.appDomain, ...release.oidc });
  if (!identity.hookSecret && !input.identity.bindHook) throw new DeliveryError("IdP 适配器既未提供 hook secret，也不支持绑定主机生成的 hook secret。");
  const d: Deployment = { orderId, plan, release, license: bundle.license, backup: bundle.backup, identity };

  const common = await script("host-common.sh");
  const host = await runSsh({
    target: order.target, step: "prepare-host", remote: rootShell(order), timeoutMs: 20 * 60_000, audit, signal,
    script: `${hostPrelude(d)}\n${common}\n${await script("prepare-host.sh")}`,
    parse: output => /^SCK_HOST_V1 (prepared|installed|reject containerd-store)\n$/u.exec(output)?.[1],
  }, execute);
  if (host === "reject containerd-store") throw new DeliveryError("主机现有 Docker 使用 containerd 镜像存储，无法按配置 digest 核验镜像。请客户确认后改用经典存储。");
  await checkpoint("prepare-host");

  if (!identity.hookSecret && input.identity.bindHook) {
    const secret = await runSsh({
      target: order.target, step: "prepare-hook", remote: rootShell(order), audit, signal,
      script: `${hostPrelude(d)}\n${common}\ncheck_binding "$binding"\nprintf 'SCK_HOOK_V1 %s\\n' "$(cat "$state/hook-secret")"\n`,
      parse: output => /^SCK_HOOK_V1 ([a-f0-9]{64})\n$/u.exec(output)?.[1],
    }, execute);
    await input.identity.bindHook({ orderId, issuer: release.oidc.issuer, clientId: release.oidc.clientId,
      hookUrl: `https://${release.appDomain}/api/internal/idp/default-scope`, secret });
    await checkpoint("bind-hook");
  }

  if (host !== "installed") {
    await stageArtifacts({ order, binding: deploymentBinding(d), release, directory: bundle.directory,
      archives: plan.archiveImages, audit, signal, execute });
    await checkpoint("artifacts");
  }

  await runSsh({
    target: order.target, step: "install-stack", remote: rootShell(order), timeoutMs: 20 * 60_000, audit, signal,
    script: `${common}\n${installPrelude(d)}\n${await script("stack-common.sh")}\n${await script("install-stack.sh")}`,
    parse: output => output === "SCK_INSTALL_V1 healthy\n" ? true : undefined,
  }, execute);
  await checkpoint("install");

  // 激活链接属于凭证：只写入订单私有目录，经受控渠道交接；报告仅给出引用。
  const reference = join(orderDir, "activation-link");
  if (!await Bun.file(reference).exists()) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(reference, `${identity.activationUrl}\n`, { mode: 0o600, flag: "wx" });
  }
  await checkpoint("handoff");
  return {
    orderId,
    status: "installed",
    appUrl: `https://${release.appDomain}/`,
    handoff: { status: "handed-off", reference },
    backup: { destination: plan.backup.destination, scheduleUtc: `${String(plan.backup.hourUtc).padStart(2, "0")}:00` },
  };
}
