import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { imageNames, sha256 } from "./bundle";
import { hostScript } from "./host-ssh";
import { installationIdForLicense, paidOrderLicenseId } from "./installation-identity";
import { deploymentBinding, hostPrelude, installPrelude, localTag, shellVars, type Deployment } from "./render";

const hex = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const images = Object.fromEntries(imageNames.map((name, i) => [name, {
  repository: `ghcr.io/example/${name}`, manifest: "", manifestDigest: hex(i + 1), configDigest: hex(i + 5),
  ...(name === "server" ? { archiveDigest: hex(9) } : {}),
}]));
const deployment = {
  orderId: "order-1",
  plan: {
    licenseId: "lic-1", publicIPv4: "203.0.113.7", region: "global", tls: "internal", archiveImages: ["server"],
    hostAliases: { "o.idp.example": "203.0.113.9" }, backup: { destination: "remote:sck", hourUtc: 4 },
  },
  release: {
    version: 1, architecture: "amd64", appDomain: "app.example", signalDomain: "signal.example", webDigest: hex(8),
    licensePublicKey: "PUBLIC", images,
    oidc: { issuer: "https://o.idp.example/t/acme", audience: "sck", clientId: "client-1" },
  },
  license: "{}",
  backup: { rcloneConfig: "[remote]\ntype = local\n", recipientPem: "-----BEGIN CERTIFICATE-----" },
  identity: {
    administrator: { subject: "user-1", email: "a@example.com", name: "Admin", slug: "acme" },
    clientSecret: "CLIENT-SECRET-VALUE", activationUrl: "https://o.idp.example/activate-account?token=ACTIVATION", hookSecret: "H".repeat(40),
  },
} as unknown as Deployment;

test("安装前缀按 manifest digest 拉取、按配置 digest 标记，归档镜像绑定归档哈希", async () => {
  const prelude = installPrelude(deployment, "docker", await hostScript("container-runtime.sh"));
  expect(prelude).toContain(`stage_image server 'ghcr.io/example/server@${hex(1)}' ${hex(5)} '${hex(9)}'`);
  expect(prelude).toContain(`stage_image surrealdb 'ghcr.io/example/surrealdb@${hex(2)}' ${hex(6)} ''`);
  expect(prelude).toContain(`binding='${deploymentBinding(deployment)}'`);
  const compose = Buffer.from(/put_file 'compose\.json' '([^']+)'/u.exec(prelude)?.[1] ?? "", "base64").toString();
  expect(JSON.parse(compose).services.server.image).toBe(localTag("server", hex(5)));
  expect(compose).toContain("o.idp.example:203.0.113.9");
  // 引擎拉 JWKS：IdP 主机与其内网别名地址一并放行，且以 = 连写，避免吞掉存储路径参数。
  expect(JSON.parse(compose).services.surrealdb.command).toEqual(["start", "--no-banner", "--allow-net=o.idp.example,203.0.113.9", "rocksdb:/data"]);
  // 激活链接只交给运营方，不进入客户主机。
  expect(prelude).not.toContain("ACTIVATION");
});

test("主机准备前缀与审计面不含任何凭证", () => {
  const prelude = hostPrelude(deployment, "docker");
  expect(prelude).toContain("generate_hook_secret='0'");
  expect(hostPrelude({ ...deployment, identity: { ...deployment.identity, hookSecret: undefined } }, "docker"))
    .toContain("generate_hook_secret='1'");
  expect(deploymentBinding(deployment)).toMatch(/^[a-f0-9]{64}$/u);
  for (const secret of ["CLIENT-SECRET-VALUE", "ACTIVATION", "H".repeat(40)]) expect(prelude).not.toContain(secret);
});

test("缺少归档 digest 的归档镜像拒绝渲染", async () => {
  const broken = { ...deployment, plan: { ...deployment.plan, archiveImages: ["caddy"] } } as unknown as Deployment;
  const runtime = await hostScript("container-runtime.sh");
  expect(() => installPrelude(broken, "docker", runtime)).toThrow();
});


test("v2 installs configure private deep links and no-store HTML without copying identity authority", async () => {
  const privateRelease = { ...deployment.release, version: 2 as const };
  const prelude = installPrelude({ ...deployment, release: privateRelease }, "docker", await hostScript("container-runtime.sh"));
  const caddy = Buffer.from(/put_file 'Caddyfile' '([^']+)'/u.exec(prelude)?.[1] ?? "", "base64").toString();
  const block = Buffer.from(/web_runtime_block='([^']+)'/u.exec(prelude)?.[1] ?? "", "base64").toString();
  expect(caddy).toContain("header @document Cache-Control \"no-store\"");
  expect(caddy).toContain("rewrite @claim /claims-start.html");
  expect(caddy).toContain("rewrite @embed /auth/embed.html");
  expect(block).toContain('"mode":"self-hosted"');
  expect(block).toContain('"surrealUrl":"wss://app.example/rpc"');
  expect(block).not.toContain("CLIENT-SECRET-VALUE");
  expect(block).not.toContain("maplayer.top");
  const legacy = installPrelude(deployment, "docker", await hostScript("container-runtime.sh"));
  expect(legacy).toContain("web_release_format='1'");
  expect(legacy).not.toContain("web_runtime_block=");
  const oldCaddy = Buffer.from(/put_file 'Caddyfile' '([^']+)'/u.exec(legacy)?.[1] ?? "", "base64").toString();
  expect(oldCaddy).toBe(`{
  admin off
}

app.example {
  tls internal
  log {
    output discard
  }
  encode zstd gzip
  @rpc path /rpc
  handle @rpc {
    reverse_proxy surrealdb:8000
  }
  handle /api/* {
    reverse_proxy server:8080
  }
  handle /health {
    reverse_proxy server:8080
  }
  handle {
    root * /srv/web
    try_files {path} /index.html
    file_server
  }
}

signal.example {
  tls internal
  log {
    output discard
  }
  @signal {
    method GET
    path /api/meeting/sfu/signal/rtc /api/meeting/sfu/signal/rtc/validate
  }
  handle @signal {
    reverse_proxy server:8080
  }
  respond 404
}
`);
});


test("客户自备证书只配置 Caddy 只读宿主挂载，不复制证书或私钥", async () => {
  const d = { ...deployment, plan: { ...deployment.plan, tls: "provided" as const } };
  const runtime = await hostScript("container-runtime.sh");
  for (const container of ["docker", "podman"] as const) {
    const p = installPrelude(d, container, runtime);
    const caddy = Buffer.from(/put_file 'Caddyfile' '([^']+)'/u.exec(p)?.[1] ?? "", "base64").toString();
    const compose = JSON.parse(Buffer.from(/put_file 'compose\.json' '([^']+)'/u.exec(p)?.[1] ?? "", "base64").toString());
    const suffix = container === "podman" ? ":ro,Z" : ":ro";
    expect(p).toContain("tls_mode='provided'");
    expect(caddy.match(/tls \/etc\/sck\/customer-tls\/current\/fullchain\.pem \/etc\/sck\/customer-tls\/current\/privkey\.pem/gu)).toHaveLength(2);
    expect(compose.services.caddy.volumes).toContain("/etc/surreal-ck-byoc/tls:/etc/sck/customer-tls" + suffix);
    expect(compose.services.server.volumes).not.toContain("/etc/surreal-ck-byoc/tls:/etc/sck/customer-tls" + suffix);
    expect(p).not.toContain("BEGIN PRIVATE KEY");
    expect(p).not.toMatch(/put_file '[^']*(?:fullchain|privkey)\.pem'/u);
  }
});

test("固定私有实例标识不由域名决定，但只接受所属订单；旧绑定保持旧算法", () => {
  const oldValue = sha256(JSON.stringify([deployment.orderId, deployment.plan.licenseId,
    deployment.release.appDomain, deployment.release.oidc.issuer])).slice(7);
  expect(deploymentBinding(deployment)).toBe(oldValue);
  const licenseId = paidOrderLicenseId({ orderId: deployment.orderId, environment: "sandbox" });
  const installationId = installationIdForLicense(licenseId);
  const stable = { ...deployment, plan: { ...deployment.plan, licenseId }, release: {
    ...deployment.release, version: 2 as const, installationId,
    oidc: { issuer: "https://o.idp.example/t/" + installationId, clientId: installationId + "-web",
      audience: "urn:surreal-ck:installation:" + installationId },
  } };
  const otherDomain = { ...stable, release: { ...stable.release, appDomain: "other.example", signalDomain: "media.other.example" } };
  expect(deploymentBinding(stable)).not.toBe(oldValue);
  expect(deploymentBinding(stable)).toBe(deploymentBinding(otherDomain));
  expect(hostPrelude(stable, "docker")).toContain("expected_install_app_origin='https://app.example'");
  expect(hostPrelude(otherDomain, "docker")).toContain("expected_install_app_origin='https://other.example'");
  expect(hostPrelude(deployment, "docker")).not.toContain("expected_install_app_origin=");
  expect(() => deploymentBinding({ ...stable, plan: { licenseId: paidOrderLicenseId({
    orderId: deployment.orderId, environment: "production",
  }) } })).toThrow();
});

test.skipIf(process.platform !== "linux")("原域名重跑、另一主机从快照恢复同一身份；换域名或旧安装器在写入前失败", async () => {
  const state = await mkdtemp("/tmp/sck-install-identity-");
  const restoredHost = await mkdtemp("/tmp/sck-restore-identity-");
  try {
    const licenseId = paidOrderLicenseId({ orderId: deployment.orderId, environment: "sandbox" });
    const installationId = installationIdForLicense(licenseId);
    const legacy = deployment;
    const stable = { ...legacy, plan: { ...legacy.plan, licenseId }, release: { ...legacy.release, version: 2 as const, installationId, oidc: {
      issuer: "https://o.idp.example/t/" + installationId, clientId: installationId + "-web",
      audience: "urn:surreal-ck:installation:" + installationId,
    } } };
    const stableBinding = deploymentBinding(stable);
    const conf = [
      "MEETING_SFU_APP_ORIGIN=https://app.example",
      "MEETING_SFU_SIGNAL_URL=https://signal.example",
      "OIDC_ISSUER=" + stable.release.oidc.issuer,
      "OIDC_CLIENT_ID=" + stable.release.oidc.clientId,
      "OIDC_AUDIENCE=" + stable.release.oidc.audience,
      "",
    ].join("\n");
    await Promise.all(Object.entries({ order: stable.orderId + "\n", binding: stableBinding + "\n",
      installed: "", "server.env": conf, "container-runtime": "docker\n",
    }).map(([name, data]) => writeFile(join(state, name), data)));

    await cp(state, restoredHost, { recursive: true });
    const common = (await hostScript("host-common.sh")).replace('"$EUID" == 0 && ', '"$EUID" -ge 0 && ');
    const prepare = await hostScript("prepare-host.sh");
    const focus = 'detect_host_platform() { host_runtime=docker; }\nhost_architecture() { printf amd64; }';
    const result = (d: Deployment, hostState = state) => Bun.spawnSync(["bash", "--noprofile", "--norc", "-s"], {
      stdin: Buffer.from([hostPrelude(d, "docker"), common.replace("state=/var/lib/surreal-ck-byoc", shellVars({ state: hostState })), focus, prepare].join("\n")),
    });
    expect(result(stable).stdout.toString()).toBe("SCK_HOST_V1 installed\n");
    expect(result(stable, restoredHost).stdout.toString()).toBe("SCK_HOST_V1 installed\n");
    expect(await readFile(join(restoredHost, "binding"), "utf8")).toBe(stableBinding + "\n");
    expect(await readFile(join(restoredHost, "server.env"), "utf8")).toBe(conf);
    for (const field of ["appDomain", "signalDomain"] as const) {
      const wrong = result({ ...stable, release: { ...stable.release, [field]: "different.example" } });
      expect(wrong.stdout.toString()).toBe("SCK_HOST_V1 reject installation-addresses\n");
    }
    const legacyAttempt = result(legacy);
    expect(legacyAttempt.exitCode).not.toBe(0);
    expect(legacyAttempt.stdout.toString()).not.toContain("SCK_HOST_V1 installed");
    expect(await readFile(join(state, "binding"), "utf8")).toBe(stableBinding + "\n");
    expect(await readFile(join(state, "server.env"), "utf8")).toBe(conf);
  } finally {
    await Promise.all([state, restoredHost].map(path => rm(path, { recursive: true, force: true })));
  }
});

test("私有申报人机核验须显式开启；固定域名和只读挂载只送后端，钥匙不进入渲染与备份", async () => {
  const release = { ...deployment.release, version: 2 as const };
  const runtimeScript = await hostScript("container-runtime.sh");
  const read = (prelude: string, name: string) => {
    const line = prelude.split("\n").find(text => text.startsWith(`  put_file '${name}' '`));
    return Buffer.from(line?.split("'")[3] ?? "", "base64").toString();
  };
  const off = installPrelude({ ...deployment, release }, "docker", runtimeScript);
  expect(off).not.toContain("turnstile");
  expect(read(off, "server.env")).not.toContain("TURNSTILE");
  const licenseId = paidOrderLicenseId({ orderId: deployment.orderId, environment: "sandbox" });
  const installationId = installationIdForLicense(licenseId);
  const stableRelease = { ...release, installationId, oidc: { issuer: "https://o.idp.example/t/" + installationId,
    clientId: installationId + "-web", audience: "urn:surreal-ck:installation:" + installationId } };
  for (const runtime of ["docker", "podman"] as const) {
    const enabledPlan = { ...deployment.plan, licenseId, tls: "provided" as const, claimsPortalTurnstile: true };
    const enabled = { ...deployment, plan: enabledPlan, release: stableRelease };
    const prelude = installPrelude(enabled, runtime, runtimeScript);
    const serverEnv = read(prelude, "server.env");
    expect(serverEnv).toContain("SELF_HOST_CLAIMS_TURNSTILE=on\n");
    expect(serverEnv).toContain("SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME=app.example\n");
    expect(serverEnv).toContain(`OIDC_ISSUER=${stableRelease.oidc.issuer}\n`);
    expect(serverEnv).toContain(`OIDC_AUDIENCE=${stableRelease.oidc.audience}\n`);
    expect(serverEnv).not.toMatch(/(?:SECRET|SITEKEY).*=/u);
    const compose = JSON.parse(read(prelude, "compose.json"));
    const suffix = runtime === "podman" ? ":ro,Z" : ":ro";
    expect(compose.services.server.volumes).toContain("/etc/surreal-ck-byoc/turnstile:/etc/sck/claims-turnstile" + suffix);
    expect(compose.services.caddy.volumes).toContain("/etc/surreal-ck-byoc/tls:/etc/sck/customer-tls" + suffix);
    expect(compose.services.server.volumes).not.toContain("/etc/surreal-ck-byoc/tls:/etc/sck/customer-tls" + suffix);
    for (const name of ["surrealdb", "caddy", "livekit", "turn"]) {
      expect(JSON.stringify(compose.services[name])).not.toContain("turnstile");
    }
    expect(read(prelude, "Caddyfile")).toContain("tls /etc/sck/customer-tls/current/fullchain.pem /etc/sck/customer-tls/current/privkey.pem");
    expect(read(prelude, "Caddyfile")).not.toContain("challenges.cloudflare.com");
    expect(read(prelude, "backup.sh")).not.toContain("/etc/surreal-ck-byoc/turnstile");
    const prepared = hostPrelude(enabled, runtime);
    expect(prepared).toContain("expected_install_app_origin='https://app.example'");
    expect(prepared).toContain("claims_turnstile_dir='/etc/surreal-ck-byoc/turnstile'");
  }
});
