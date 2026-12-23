import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { createDeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { paidDeliveryAuthorization } from "./delivery-authorization";
import { preProvisionedIdentity, type IdentityProvisioningAdapter } from "./identity";
import { deliver } from "./install";
import { configuredLicenseIssuer, generateLicenseKey } from "./license";
import { httpsOrigin, maHonoIdentityMetadata, maHonoIdentityProvisioning, readOrderAdministrator, requireInstallationAudience, verifiedOrderLicense } from "./ma-hono-identity";
import { finishRevocation, isRevoked, loadOrder, orderKeyRevocationScript, parseEndpoint, prepareOrder } from "./order";
import { parsePreflight, preflightScript } from "./preflight";
import { readPrivateFile } from "./private-state";
import { DeliveryError, runSsh } from "./ssh";
import type { SshAudit } from "./ssh";

const help = `自部署版许可证签发与 SSH 交付

pnpm --silent --filter deployer deliver --generate-license-key
pnpm --silent --filter deployer deliver --order ID --issue-license
pnpm --filter deployer deliver --order ID --host HOST --user USER --known-hosts PATH [--port 22] --prepare-key
pnpm --filter deployer deliver --order ID --host HOST --preflight
pnpm --filter deployer deliver --order ID --identity-metadata --app-domain DOMAIN [--new-installation-identity]
pnpm --filter deployer deliver --order ID --host HOST --install --plan PLAN --release-key PEM --administrator-file FILE
pnpm --filter deployer deliver --order ID --idp-disable-dry-run
pnpm --filter deployer deliver --order ID --host HOST --revoke-key

人工预建的存量订单使用 --identity HANDOFF 代替 --administrator-file FILE。
新安装生成清单、签发许可证、准备密钥或独立预检时使用 --new-installation-identity；旧实例沿用已验签清单的原身份。
通用选项为 --state-dir PATH 和 --format human|json。
`;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new DeliveryError(`缺少交付服务配置 ${name}。`);
  return value;
}

async function readTokenFile(name: string): Promise<string> {
  const path = requiredEnv(name);
  try {
    return (await readPrivateFile(path, 2048)).trim();
  } catch {
    throw new DeliveryError(`交付服务配置 ${name} 指向的凭据文件不可读或权限无效。`);
  }
}

function orderControlOrigin(value: string): string {
  const url = URL.parse(value);
  if (url?.origin.startsWith("http://127.0.0.1:") && (value === url.origin || value === `${url.origin}/`)) return url.origin;
  return httpsOrigin(value);
}

async function checkNewIdentity(): Promise<void> {
  await requireInstallationAudience({
    adminOrigin: requiredEnv("DEPLOYER_MA_HONO_ORIGIN"),
    adminToken: await readTokenFile("DEPLOYER_MA_HONO_TOKEN_FILE"),
  });
}

const audit: SshAudit[] = [];
let json = false;

async function main() {
  const { values } = parseArgs({
    options: {
      order: { type: "string" },
      host: { type: "string" },
      user: { type: "string" },
      port: { type: "string" },
      "known-hosts": { type: "string" },
      "state-dir": { type: "string" },
      format: { type: "string", default: "human" },
      "generate-license-key": { type: "boolean" },
      "issue-license": { type: "boolean" },
      "prepare-key": { type: "boolean" },
      preflight: { type: "boolean" },
      "revoke-key": { type: "boolean" },
      install: { type: "boolean" },
      plan: { type: "string" },
      "release-key": { type: "string" },
      identity: { type: "string" },
      "administrator-file": { type: "string" },
      "app-domain": { type: "string" },
      "identity-metadata": { type: "boolean" },
      "new-installation-identity": { type: "boolean" },
      "idp-disable-dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  json = values.format === "json";
  if (!json && values.format !== "human") throw new DeliveryError("--format 须为 human 或 json。");

  const id = values.order;
  const host = values.host;
  const base = values["state-dir"] ?? join(homedir(), ".local", "state", "surreal-ck", "deployer");
  const operations = [
    values["generate-license-key"], values["issue-license"],
    values["prepare-key"], values.preflight, values.install, values["revoke-key"],
    values["identity-metadata"], values["idp-disable-dry-run"],
  ];
  if (operations.filter(Boolean).length !== 1) throw new DeliveryError("请指定恰好一个操作。使用 --help 查看用法。");
  if (values["generate-license-key"]) {
    const publicKey = await generateLicenseKey(base);
    console.log(json ? JSON.stringify({ publicKey }) : publicKey.trimEnd());
    return;
  }
  if (values["new-installation-identity"] && !(values["identity-metadata"] || values["issue-license"]
    || values["prepare-key"] || values.preflight || values.install)) {
    throw new DeliveryError("固定安装身份选项仅用于准备或执行新安装。");
  }
  if (values["issue-license"]) {
    if (!id) throw new DeliveryError("许可证签发需要 --order。");
    if (values["new-installation-identity"]) await checkNewIdentity();
    const issued = await configuredLicenseIssuer(base).issue(id);
    console.log(json
      ? JSON.stringify({ status: "license-issued", ...issued })
      : `许可证 ${issued.licenseId} 的升级截止日为 ${issued.updatesUntil}，文件已保存到 ${issued.licenseFile}。`);
    return;
  }
  if (!id) throw new DeliveryError("请指定 --order。");

  if (values["new-installation-identity"]) await checkNewIdentity();
  if (values["identity-metadata"]) {
    if (!values["app-domain"]) throw new DeliveryError("生成签名清单所需的公开 IdP 参数时须指定 --app-domain。");
    const origin = requiredEnv("DEPLOYER_MA_HONO_ORIGIN");
    if (values["new-installation-identity"]) {
      const control = createDeliveryControlClient({
        baseUrl: orderControlOrigin(requiredEnv("DEPLOYER_DELIVERY_CONTROL_ORIGIN")),
        token: await readTokenFile("DEPLOYER_DELIVERY_CONTROL_TOKEN_FILE"),
      });
      const licenseId = await verifiedOrderLicense(id, control.licensePayment);
      console.log(JSON.stringify(maHonoIdentityMetadata(id, values["app-domain"], origin, { licenseId })));
    } else {
      console.log(JSON.stringify(maHonoIdentityMetadata(id, values["app-domain"], origin)));
    }
  } else if (values["idp-disable-dry-run"]) {
    const identity = maHonoIdentityProvisioning({
      stateDir: base,
      adminOrigin: requiredEnv("DEPLOYER_MA_HONO_ORIGIN"),
      adminToken: await readTokenFile("DEPLOYER_MA_HONO_TOKEN_FILE"),
    });
    const plan = await identity.planDeactivation({ orderId: id });
    const description = {
      "not-found": "本单尚未开通租户。",
      "already-disabled": "本单租户已停用。",
      "would-disable": "待运营确认后在 ma_hono 管理台停用。",
    }[plan.status];
    console.log(json ? JSON.stringify({ orderId: id, dryRun: true, ...plan }) : `订单 ${id} 的 IdP 停用预览\n${plan.issuer}\n${description}`);
  } else if (!host) {
    throw new DeliveryError("SSH 操作须指定 --host。");
  } else if (values["prepare-key"]) {
    const knownHostsPath = values["known-hosts"];
    const port = values.port ?? "22";
    if (!knownHostsPath || !/^\d{1,5}$/u.test(port)) throw new DeliveryError("请指定 --known-hosts 和有效的 SSH 端口。");
    const endpoint = parseEndpoint(host, values.user, Number(port));
    const order = await prepareOrder({ base, id, endpoint, knownHostsPath });
    console.log(json
      ? JSON.stringify({ orderId: id, status: "key-prepared", publicKey: order.publicKey })
      : `订单 ${id} 的 SSH 公钥\n${order.publicKey}\n\n私钥保存在当前 ssh-agent 中，有效期为 1 小时。`);
  } else {
    if (values.user || values.port || values["known-hosts"]) throw new DeliveryError("SSH 用户、端口和主机公钥在准备订单密钥时绑定。");
    const order = await loadOrder(base, id);
    if (order.target.host !== host.toLowerCase()) throw new DeliveryError("--host 与订单绑定的 SSH 主机不一致。");
    const revoked = await isRevoked(order);
    if (values.preflight) {
      if (revoked) throw new DeliveryError("该订单公钥已吊销。");
      const result = await runSsh({ target: order.target, step: "host-preflight", script: await preflightScript(), parse: parsePreflight, audit });
      console.log(json ? JSON.stringify({ orderId: id, ...result, audit }) : result.status === "ready"
        ? `订单 ${id} 主机预检通过（${result.os} ${result.version} · ${result.arch}）。`
        : `订单 ${id} 主机未通过预检。${result.reason}`);
      if (result.status === "rejected") process.exitCode = 1;
    } else if (values.install) {
      if (revoked) throw new DeliveryError("该订单公钥已吊销。");
      if (!values.plan || !values["release-key"] || Boolean(values.identity) === Boolean(values["administrator-file"])) {
        throw new DeliveryError("安装须指定 --plan、--release-key 以及 --administrator-file 或 --identity 中的一项。");
      }

      let identity: IdentityProvisioningAdapter;
      if (values.identity) {
        identity = preProvisionedIdentity(values.identity);
      } else {
        const administratorFile = values["administrator-file"];
        if (!administratorFile) throw new DeliveryError("缺少首个管理员文件。");
        const administrator = await readOrderAdministrator(administratorFile, id);
        const token = await readTokenFile("DEPLOYER_DELIVERY_CONTROL_TOKEN_FILE");
        if (!/^[A-Za-z0-9_-]{32,512}$/u.test(token)) throw new DeliveryError("交付订单控制面凭据格式无效。");
        const control = createDeliveryControlClient({
          baseUrl: orderControlOrigin(requiredEnv("DEPLOYER_DELIVERY_CONTROL_ORIGIN")),
          token,
        });
        identity = maHonoIdentityProvisioning({
          stateDir: base,
          adminOrigin: requiredEnv("DEPLOYER_MA_HONO_ORIGIN"),
          adminToken: await readTokenFile("DEPLOYER_MA_HONO_TOKEN_FILE"),
          licensePayment: control.licensePayment,
          provisioning: { administrator, authorize: paidDeliveryAuthorization(control) },
        });
      }
      const report = await deliver({
        order, orderId: id, planFile: values.plan, releaseKeyFile: values["release-key"],
        identity,
        licenseIssuer: paddleTransactionId.safeParse(id).success ? configuredLicenseIssuer(base) : undefined,
        audit,
      });
      console.log(json ? JSON.stringify({ ...report, audit }) : `订单 ${id} 安装完成：${report.appUrl}\n首个管理员激活链接已写入 ${report.handoff.reference}，请经受控渠道交接。\n备份目标 ${report.backup.destination}，每日 ${report.backup.scheduleUtc} UTC。`);
    } else {
      if (!revoked) {
        await runSsh({
          target: order.target, step: "revoke-order-key", script: await orderKeyRevocationScript(), audit,
          publicKeyBlob: order.publicKeyBlob,
          parse: (output) => output === "SCK_ORDER_KEY_REVOKED_V1\n" ? true : undefined,
        });
      }
      await finishRevocation(order);
      console.log(json ? JSON.stringify({ orderId: id, status: "key-revoked", audit }) : `订单 ${id} 的 SSH 公钥已吊销。`);
    }
  }
}

try {
  await main();
} catch (error) {
  // 禁止把 SSH 输出、环境和异常对象带入日志。
  const message = error instanceof DeliveryError ? error.message : "交付操作失败。请核对参数、订单文件和本机 OpenSSH 工具。";
  if (json) console.log(JSON.stringify({ status: "failed", error: message, audit }));
  else console.error(message);
  process.exitCode = 1;
}
