import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { cloudAuthorizationConfig, type CloudAuthorizationConfig } from "@surreal-ck/shared/delivery-cloud-authorization";
import { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import { createDeliveryControlClient, createDeliveryUploadHandler } from "@surreal-ck/shared/delivery-upload-service";
import { orderAgent } from "./agent";
import { aliyunAdapter } from "./cloud/aliyun";
import { awsAdapter } from "./cloud/aws";
import { azureAdapter } from "./cloud/azure";
import { digitalOceanAdapter } from "./cloud/digitalocean";
import { gcpAdapter } from "./cloud/gcp";
import { hetznerAdapter } from "./cloud/hetzner";
import { sshCloudHost } from "./cloud/host";
import { huaweiAdapter } from "./cloud/huawei";
import { cloudIdentity } from "./cloud/identity";
import { audited, baseEnv, createCloudIO, type CloudIO } from "./cloud/io";
import { privateDirectory } from "./cloud/local";
import { ociAdapter } from "./cloud/oci";
import { tencentAdapter } from "./cloud/tencent";
import { openTofu } from "./cloud/tofu";
import { apiFailure, type CloudAdapters } from "./cloud/types";
import { volcengineAdapter } from "./cloud/volcengine";
import { cloudWorker } from "./cloud/worker";
import { createLicenseRenewalWorker, LicenseIssuer } from "./license";
import { DeliveryError } from "./ssh";
import { runDeliveryLoop, uploadRateLimit } from "./resident";
import { createDeliveryUpdateGate } from "./update-gate";
import { upgradeWorker } from "./upgrade";

function adapters(publicConfig: CloudAuthorizationConfig, io: CloudIO): CloudAdapters {
  const env = process.env;
  const select = (keys: string[]) => Object.fromEntries(keys.flatMap(key => {
    const value = env[key];
    return value ? [[key, value]] : [];
  }));
  return {
    aws: publicConfig.aws ? awsAdapter(io, select([
      "AWS_PROFILE", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN",
    ]), publicConfig.aws.principal) : undefined,
    gcp: publicConfig.gcp ? gcpAdapter(io, signal => audited(io, "gcp:company-credentials", async () => {
      const result = await io.command({
        argv: ["gcloud", "auth", "application-default", "print-access-token", "--quiet"],
        env: { ...baseEnv(), ...select(["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG"]) }, signal,
      });
      if (result.code !== 0 || !result.stdout.trim()) apiFailure();
      return result.stdout.trim();
    })) : undefined,
    azure: publicConfig.azure && env.DELIVERY_AZURE_CLIENT_SECRET
      ? azureAdapter(io, { clientId: publicConfig.azure, credential: env.DELIVERY_AZURE_CLIENT_SECRET }) : undefined,
    aliyun: publicConfig.aliyun && env.ALIBABA_CLOUD_ACCESS_KEY_ID && env.ALIBABA_CLOUD_ACCESS_KEY_SECRET
      ? aliyunAdapter(io, {
        AccessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID,
        AccessKeySecret: env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
        SecurityToken: env.ALIBABA_CLOUD_SECURITY_TOKEN,
      }, publicConfig.aliyun) : undefined,
    tencent: publicConfig.tencent && env.TENCENTCLOUD_SECRET_ID && env.TENCENTCLOUD_SECRET_KEY
      ? tencentAdapter(io, {
        secretId: env.TENCENTCLOUD_SECRET_ID, secretKey: env.TENCENTCLOUD_SECRET_KEY, token: env.TENCENTCLOUD_SECURITY_TOKEN,
      }, publicConfig.tencent) : undefined,
    hetzner: publicConfig.hetzner ? hetznerAdapter(io) : undefined,
    huawei: publicConfig.huawei && env.HW_ACCESS_KEY && env.HW_SECRET_KEY ? huaweiAdapter(io, {
      accessKey: env.HW_ACCESS_KEY, secretKey: env.HW_SECRET_KEY, token: env.HW_SECURITY_TOKEN,
    }, publicConfig.huawei) : undefined,
    digitalocean: publicConfig.digitalocean ? digitalOceanAdapter(io) : undefined,
    oci: publicConfig.oci ? ociAdapter(io) : undefined,
    volcengine: publicConfig.volcengine && env.VOLCENGINE_ACCESS_KEY && env.VOLCENGINE_SECRET_KEY ? volcengineAdapter(io, {
      accessKey: env.VOLCENGINE_ACCESS_KEY, secretKey: env.VOLCENGINE_SECRET_KEY, token: env.VOLCENGINE_SESSION_TOKEN,
    }, publicConfig.volcengine) : undefined,
  };
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({ options: { once: { type: "boolean" }, "preflight-only": { type: "boolean" } } });
  const config = z.object({
    DELIVERY_STATE_DIR: z.string().startsWith("/"),
    DELIVERY_CONTROL_URL: z.url().refine(value => {
      const url = new URL(value);
      return !url.username && !url.password && (url.protocol === "https:"
        || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)));
    }),
    DELIVERY_CONTROL_TOKEN: z.string().regex(/^\S{32,512}$/u),
    DELIVERY_SSH_CIDR: z.cidrv4().refine(value => value.endsWith("/32")),
    DELIVERY_CLOUD_AUTHORIZATION: z.string(),
    DELIVERY_UPLOAD_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  }).parse(process.env);
  const authorization = cloudAuthorizationConfig.parse(JSON.parse(config.DELIVERY_CLOUD_AUTHORIZATION));
  const statePath = resolve(config.DELIVERY_STATE_DIR);
  const control = createDeliveryControlClient({
    baseUrl: config.DELIVERY_CONTROL_URL, token: config.DELIVERY_CONTROL_TOKEN,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(8_000) }),
  });
  // Check once before opening the worker, including before any claim can issue or prepare resources.
  const identity = await cloudIdentity(statePath, {
    DEPLOYER_MA_HONO_ORIGIN: process.env.DEPLOYER_MA_HONO_ORIGIN,
    DEPLOYER_MA_HONO_TOKEN_FILE: process.env.DEPLOYER_MA_HONO_TOKEN_FILE,
  }, undefined, { checkBeforeStart: true, licensePayment: control.licensePayment });
  if (!values["preflight-only"]) await orderAgent();
  const stateDir = await privateDirectory(statePath);
  const vault = new DeliveryCredentialVault(join(stateDir, "credentials"));
  const updateGate = createDeliveryUpdateGate("/opt/surreal-ck-delivery/.update-fence", control.hasActiveLease);
  const io = createCloudIO(event => console.log(JSON.stringify(event)));
  const licenseIssuer = new LicenseIssuer(stateDir, control);
  const run = cloudWorker({
    stateDir, vault, control, authorization, productionCidr: config.DELIVERY_SSH_CIDR,
    adapters: adapters(authorization, io), provisioner: openTofu(io),
    host: sshCloudHost(join(stateDir, "inputs"), licenseIssuer, identity),
  });
  const upgrade = upgradeWorker({ stateDir, control, licenseIssuer });
  const claim = { preflightOnly: values["preflight-only"] };
  const renewLicense = createLicenseRenewalWorker(stateDir, control);
  if (values.once) {
    await updateGate.run(async () => {
      const upgraded = !values["preflight-only"] && await upgrade();
      if (!upgraded) await run(claim);
      await vault.sweep(control);
      if (!claim.preflightOnly) await renewLicense();
    }, undefined);
    return;
  }
  const draining = new AbortController();
  const abortStage = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const shutdown = () => {
    if (draining.signal.aborted) return;
    draining.abort();
    deadline = setTimeout(() => abortStage.abort(), 20_000);
  };
  const allowedOrigin = "https://l.maplayer.top";
  const upload = createDeliveryUploadHandler({ vault, control, allowedOrigin, allowRequest: uploadRateLimit() });
  const unavailable = (request: Request) => new Response(null, {
    status: 503,
    headers: {
      "Cache-Control": "no-store", Vary: "Origin",
      ...(request.headers.get("Origin") === allowedOrigin ? { "Access-Control-Allow-Origin": allowedOrigin } : {}),
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: config.DELIVERY_UPLOAD_PORT,
    // 由上传处理器限制请求体大小，否则 Bun 会在执行 CORS 检查前返回 413。
    maxRequestBodySize: Infinity, idleTimeout: 10,
    async fetch(request) {
      try {
        if (draining.signal.aborted) return unavailable(request);
        if (request.method === "GET") {
          const path = new URL(request.url).pathname;
          const headers = { "Cache-Control": "no-store" };
          if (path === "/health") return new Response("ok\n", { headers });
          if (path === "/maintenance-ready") {
            return await updateGate.ready() ? new Response("ready\n", { headers }) : unavailable(request);
          }
        }
        return await updateGate.run(() => upload(request), unavailable(request));
      } catch {
        return unavailable(request);
      }
    },
    error: () => new Response(null, { status: 503 }),
  });
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  try {
    const installLoop = runDeliveryLoop({
      runStage: (signal, onClaimed) => updateGate.run(() => run(claim, signal, onClaimed), false),
      sweep: async signal => {
        await Promise.all([
          updateGate.run(() => vault.sweep(control, signal), undefined),
          claim.preflightOnly ? undefined : updateGate.run(renewLicense, undefined).catch(() => {
            console.error("许可证续费处理失败，下轮将重试，请核对订单控制面与签发目录。");
          }),
        ]);
      },
      stop: draining.signal, abortStage: abortStage.signal,
      onStageError: () => console.error("交付租约或订单操作失败，请核对控制面连接和交付审核记录。"),
      onSweepError: () => console.error("交付凭证清理失败，请检查私有目录。"),
    });
    const upgradeLoop = values["preflight-only"] ? undefined : runDeliveryLoop({
      runStage: (signal, onClaimed) => updateGate.run(() => upgrade(undefined, signal, onClaimed), false),
      sweep: async () => {},
      stop: draining.signal, abortStage: abortStage.signal,
      onStageError: () => console.error("升级租约或订单操作失败，请核对控制面连接和私有升级报告。"),
      onSweepError: () => {},
    });
    await Promise.all([installLoop, upgradeLoop]);
  } finally {
    clearTimeout(deadline);
    await server.stop(false);
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof DeliveryError ? error.message : "交付进程启动或执行失败，请核对私有目录、可用云工具和控制面配置。");
  process.exitCode = 1;
}
