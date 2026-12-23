import { dirname, join } from "node:path";
import { atomicFile } from "./atomic-file";
import { readBundle, type CloudBundleBinding, type SelfHostRelease } from "./bundle";
import { hostScript as script, rootShell, stageArtifacts } from "./host-ssh";
import type { IdentityProvisioningAdapter, IdentityProvisioningInput } from "./identity";
import type { LicenseIssuer } from "./license";
import type { Order } from "./order";
import { parsePreflight, preflightScript, runtimeFor } from "./preflight";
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
const preparationErrors: Record<string, string> = {
  os: "主机发行版或版本不在支持范围内。",
  platform: "主机架构或容器运行时与预检、现有安装不一致。",
  "installation-addresses": "本次安装的应用或登录地址与现有安装不一致。当前版本不支持换域名。",
  "rpm-repositories": "无法安装 EL9 依赖，请核对系统软件源与 EPEL 9。",
  "podman-services": "无法启动或连接本机 Podman 和 firewalld 服务。",
  "compose-provider": "无法安装或运行已签名的 Compose RPM。",
  "claims-turnstile": "私有申报人机核验文件未通过预检。请在 /etc/surreal-ck-byoc/turnstile 放置客户 sitekey、secret 两个仅 root 可读的常规文件；不能使用 Cloudflare 测试密钥。",
  "containerd-store": "主机现有 Docker 使用 containerd 镜像存储，无法按配置 digest 核验镜像。请客户确认后改用经典存储。",
};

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
  const identityInput = (release: SelfHostRelease): IdentityProvisioningInput => ({
    orderId, appDomain: release.appDomain, ...release.oidc,
    ...(release.installationId !== undefined ? { installationId: release.installationId } : {}),
  });
  const checkInstallation = input.identity.checkInstallation?.bind(input.identity);
  const bundle = await readBundle(input.planFile, input.releaseKeyFile, orderId, {
    cloud: input.cloud, licenseIssuer: input.licenseIssuer,
    checkInstallation: checkInstallation && (release => checkInstallation(identityInput(release))),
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

  const preflight = await runSsh({ target: order.target, step: "host-preflight", script: await preflightScript(), parse: parsePreflight, audit, signal }, execute);
  if (preflight.status !== "ready") throw new DeliveryError(`主机未通过预检。${preflight.reason}`);
  if (preflight.arch !== release.architecture) throw new DeliveryError("主机 CPU 架构与发布包不一致。");
  const runtime = runtimeFor(preflight.os);
  await checkpoint("preflight");

  const identity = await input.identity.resolve(identityInput(release));
  if (!identity.hookSecret && !input.identity.bindHook) throw new DeliveryError("IdP 适配器既未提供 hook secret，也不支持绑定主机生成的 hook secret。");
  const d: Deployment = { orderId, plan, release, license: bundle.license, backup: bundle.backup, identity };

  const [common, platform, containerRuntime] = await Promise.all([
    script("host-common.sh"), script("platform.sh"), script("container-runtime.sh"),
  ]);
  const host = await runSsh({
    target: order.target, step: "prepare-host", remote: rootShell(order), timeoutMs: 20 * 60_000, audit, signal,
    script: `${hostPrelude(d, runtime)}\n${common}\n${platform}\n${await script("prepare-host.sh")}`,
    parse: output => /^SCK_HOST_V1 (prepared|installed|reject [a-z-]+)\n$/u.exec(output)?.[1],
  }, execute);
  if (host.startsWith("reject ")) throw new DeliveryError(preparationErrors[host.slice(7)] ?? "主机准备未通过。");
  await checkpoint("prepare-host");

  if (!identity.hookSecret && input.identity.bindHook) {
    const secret = await runSsh({
      target: order.target, step: "prepare-hook", remote: rootShell(order), audit, signal,
      script: `${hostPrelude(d, runtime)}\n${common}\ncheck_binding "$binding"\nprintf 'SCK_HOOK_V1 %s\\n' "$(cat "$state/hook-secret")"\n`,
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

  const tlsManager = await script("customer-tls.sh");
  const tlsManagerProgram = plan.tls === "provided" ? `install_customer_tls_management() {
  printf '%s\\n' "$app_domain" "$signal_domain" > "$state/customer-tls-domains"
  local tls_manager_file
  tls_manager_file=$(mktemp /usr/local/sbin/.sck-byoc-customer-tls.XXXXXXXX)
  printf '%s' '${Buffer.from(tlsManager).toString("base64")}' | base64 -d > "$tls_manager_file"
  chmod 0700 "$tls_manager_file"
  mv -Tf -- "$tls_manager_file" /usr/local/sbin/sck-byoc-customer-tls
  cat >/etc/systemd/system/sck-byoc-customer-tls.service <<'TLS_SERVICE'
[Unit]
Description=Check customer TLS certificate expiration
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/sck-byoc-customer-tls check
TLS_SERVICE
  cat >/etc/systemd/system/sck-byoc-customer-tls.timer <<'TLS_TIMER'
[Unit]
Description=Check customer TLS certificates daily
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
TLS_TIMER
  chmod 0644 /etc/systemd/system/sck-byoc-customer-tls.{service,timer}
  systemctl daemon-reload
  systemctl enable --now sck-byoc-customer-tls.timer >/dev/null 2>&1
}` : "";
  await runSsh({
    target: order.target, step: "install-stack", remote: rootShell(order), timeoutMs: 20 * 60_000, audit, signal,
    script: `${common}\n${platform}\n${installPrelude(d, runtime, containerRuntime)}\n${containerRuntime}\n${tlsManager}\n${tlsManagerProgram}\n${await script("stack-common.sh")}\n${await script("install-stack.sh")}`,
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
