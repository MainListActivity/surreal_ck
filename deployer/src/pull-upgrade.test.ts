import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { generateKeyPairSync, sign } from "node:crypto";
import { WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import { sha256, verifyRelease } from "./bundle";
import { installationAudience, installationIdForLicense, paidOrderLicenseId } from "./installation-identity";
import { join } from "node:path";
import type { PullAgentCheck } from "@surreal-ck/shared/delivery-pull-agent";
import { pullUpgradeInputs, utcSecond } from "../acceptance/pull-upgrade-inputs";
import { applyPulledUpgrade, fetchPullUpgrade, pollPullAgent, type PullUpgradeClient } from "./pull-upgrade";

async function fixture<T>(run: (root: string) => Promise<T>) {
  const root = await mkdtemp("/tmp/sck-pull-fixture-");
  try { return await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("仅从配置的 HTTPS 路径拉取签名清单，拒绝失效签名、过期版本和跳转", () => fixture(async root => {
  const valid = await pullUpgradeInputs(root);
  const request: typeof valid.fetch = async (url, init) => {
    expect(url.href).toBe(valid.source + valid.target.manifest.slice(7) + "/release.json");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).has("Authorization")).toBeFalse();
    return valid.fetch(url, init);
  };
  const inputs = { ...valid, manifest: valid.target.manifest, fetch: request };
  expect((await fetchPullUpgrade(inputs)).tracking.sequence).toBe(3);
  await expect(fetchPullUpgrade({ ...inputs, publicKey: "invalid key" })).rejects.toMatchObject({ reason: "release_invalid" });
  await expect(fetchPullUpgrade({ ...inputs, source: inputs.source.replace("https:", "http:") })).rejects.toThrow();
  await expect(fetchPullUpgrade({ ...inputs, fetch: async () => Response.redirect("https://other.example.test/") })).rejects.toThrow();
}));

test("签名有效的过期清单也拒绝执行", () => fixture(async root => {
  const input = await pullUpgradeInputs(root, { expiresAt: utcSecond(Date.now() - 60_000) });
  await expect(fetchPullUpgrade({ ...input, manifest: input.target.manifest })).rejects.toMatchObject({ reason: "release_expired" });
}));

test.each([
  { name: "许可更新期已过", reason: "license_ineligible", paidAt: "2020-01-01T00:00:00.000Z", baselineSequence: 2 },
  { name: "重放了低于本机的发布序号", reason: "downgrade", installed: "4", baselineSequence: 2 },
  { name: "重放安装基线的发布序号", reason: "downgrade", baselineSequence: 3 },
  { name: "发布验签失败", reason: "release_invalid", badKey: true, baselineSequence: 2 },
  { name: "静态包摘要不符", reason: "image_mismatch", badArtifact: true, baselineSequence: 2 },
])("$name 时在本机升级步骤前拒绝", scenario => fixture(async root => {
  const input = await pullUpgradeInputs(root, { paidAt: scenario.paidAt });
  if (scenario.installed) await Bun.write(join(input.stateDir, "release-sequence"), scenario.installed + "\n");
  const control: Omit<PullUpgradeClient, "pulse"> = {
    claim: async () => input.lease, renew: async () => { throw new Error("不应授权执行"); },
    finish: async () => true,
  };
  const report = await applyPulledUpgrade({ ...input, baselineSequence: scenario.baselineSequence, control,
    publicKey: scenario.badKey ? "invalid key" : input.publicKey,
    fetch: (url, init) => scenario.badArtifact && url.pathname.endsWith("/web.tar.gz")
      ? Promise.resolve(new Response("different asset")) : input.fetch(url, init),
    backupDestination: "fixture:backup", tls: "internal",
    runStack: async () => { throw new Error("不应调用本机升级流程"); },
  });
  expect(report).toMatchObject({ status: "refused", reason: scenario.reason });
}));

test("控制面意外返回提前生效的租约时，主机仍拒绝在窗口外执行", () => fixture(async root => {
  const input = await pullUpgradeInputs(root);
  const lease = { ...input.lease, window: { ...input.lease.window, startsAt: utcSecond(Date.now() + 60_000) } };
  const control: Omit<PullUpgradeClient, "pulse"> = {
    claim: async () => lease, renew: async () => { throw new Error("不应授权执行"); },
    finish: async () => true,
  };
  const result = await applyPulledUpgrade({ ...input, baselineSequence: 2, control, backupDestination: "fixture:backup", tls: "internal",
    fetch: async () => { throw new Error("窗口外不应下载"); },
    runStack: async () => { throw new Error("窗口外不应执行"); },
  });
  expect(result).toMatchObject({ status: "expired", reason: "window_closed" });
}));

test("发布源断开时上报不可用，恢复后继续拉取清单", () => fixture(async root => {
  const input = await pullUpgradeInputs(root);
  const checks: PullAgentCheck[] = [];
  let wakes = 0;
  const poll = (request: typeof input.fetch) => pollPullAgent({ ...input, fetch: request,
    control: { pulse: async check => {
      if (check) checks.push(check);
      return { offer: input.lease.offer, ready: !check };
    } },
    trigger: async () => { wakes++; },
  });
  await poll(async () => { throw new TypeError("fixture network offline"); });
  await poll(input.fetch);
  expect(checks.map(check => check.result)).toEqual(["unavailable", "verified"]);
  expect(wakes).toBe(2);
}));

test("下载断网后重领租约，回执遇到断网时复用已落盘回执", () => fixture(async root => {
  const input = await pullUpgradeInputs(root);
  let runs = 0;
  let finishes = 0;
  const control: Omit<PullUpgradeClient, "pulse"> = {
    claim: async () => ({ ...input.lease, leaseId: crypto.randomUUID() }),
    renew: async () => true,
    finish: async () => {
      if (++finishes === 1) throw new TypeError("receipt network offline");
      return true;
    },
  };
  const execute = (fetch: typeof input.fetch) => applyPulledUpgrade({ ...input, fetch, baselineSequence: 2,
    control, backupDestination: "fixture:backup", tls: "internal",
    runStack: async script => {
      expect(script).toContain("transport='pull'");
      runs++;
      return { status: "rolled_back", reason: "health_failed" };
    },
  });
  await expect(execute(async (url, init) => {
    if (url.pathname.endsWith("/web.tar.gz")) throw new TypeError("artifact network offline");
    return input.fetch(url, init);
  })).rejects.toThrow("artifact network offline");
  expect(runs).toBe(0);
  await expect(execute(input.fetch)).rejects.toThrow("receipt network offline");
  const saved = await Bun.file(join(input.stateDir, "upgrades", input.lease.offer.id, "pull-report.json")).json();
  const report = await execute(async () => { throw new Error("补报回执无需再次拉取"); });
  expect(report).toEqual(saved);
  expect(report).toMatchObject({ status: "rolled_back", reason: "health_failed" });
  expect(runs).toBe(1);
  expect(finishes).toBe(2);
}));


test("签名 v2 拉取须核归档后才传入主机私有渲染参数", () => fixture(async root => {
  const neutral = join(root, "neutral");
  await mkdir(join(neutral, "auth"), { recursive: true });
  const link = '<a data-sck-provider-link="status" href="https://status.maplayer.top/">Status</a>';
  await Promise.all([
    writeFile(join(neutral, "index.html"), WEB_RUNTIME_CONFIG_PLACEHOLDER + link),
    writeFile(join(neutral, "claims-start.html"), WEB_RUNTIME_CONFIG_PLACEHOLDER + link),
    writeFile(join(neutral, "auth", "embed.html"), WEB_RUNTIME_CONFIG_PLACEHOLDER),
  ]);
  const archive = join(root, "neutral-web.tar.gz");
  expect(Bun.spawnSync(["tar", "-C", neutral, "-czf", archive, "."]).success).toBeTrue();
  const web = await readFile(archive);
  const input = await pullUpgradeInputs(root, { web });
  const payload = Buffer.from(JSON.stringify({ ...input.target.release, version: 2 }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const envelope = JSON.stringify({ payload: payload.toString("base64url"), signature: sign(null, payload, privateKey).toString("base64url") });
  const manifest = sha256(envelope);
  const lease = { ...input.lease, offer: { ...input.lease.offer, manifest } };
  const ownFetch = (tampered: boolean): typeof input.fetch => async (url, init) => {
    expect(init.redirect).toBe("error");
    const prefix = input.source + manifest.slice(7) + "/";
    if (url.href === prefix + "release.json") return new Response(envelope);
    if (url.href === prefix + "web.tar.gz") return new Response(tampered ? "different payload" : new Uint8Array(web));
    throw new Error("unexpected local fixture URL");
  };
  let runs = 0;
  const run = (tampered: boolean) => applyPulledUpgrade({ ...input, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    baselineSequence: 2, control: { claim: async () => lease, renew: async () => true, finish: async () => true },
    fetch: ownFetch(tampered), backupDestination: "fixture:backup", tls: "internal",
    runStack: async script => {
      runs++;
      expect(script).toContain("web_release_format='2'");
      expect(script).toContain(`web_digest='${sha256(web)}'`);
      const bag = Buffer.from(/web_runtime_block='([^']+)'/u.exec(script)?.[1] ?? "", "base64").toString();
      expect(bag).toContain('"mode":"self-hosted"');
      expect(bag).toContain(`"surrealUrl":"wss://${input.target.release.appDomain}/rpc"`);
      expect(bag).not.toContain("maplayer.top");
      return { status: "rolled_back", reason: "health_failed" };
    },
  });
  const refused = await run(true);
  expect(refused).toMatchObject({ status: "refused", reason: "image_mismatch" });
  expect(runs).toBe(0);
  // A completed refusal is immutable; a fresh offer is needed to retry.
  const oldId = lease.offer.id;
  lease.offer.id = crypto.randomUUID();
  expect(lease.offer.id).not.toBe(oldId);
  expect(await run(false)).toMatchObject({ status: "rolled_back", reason: "health_failed" });
  expect(runs).toBe(1);
  expect(sha256(await readFile(archive))).toBe(sha256(web));
}));

test("签名清单的可选安装编号必须配对固定 OIDC audience、客户端、issuer 和中性网页格式", () => fixture(async root => {
  const input = await pullUpgradeInputs(root);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const verified = (candidate: unknown) => {
    const payload = Buffer.from(JSON.stringify(candidate));
    return verifyRelease({ payload: payload.toString("base64url"), signature: sign(null, payload, privateKey).toString("base64url") }, pem);
  };
  const legacy = input.target.release;
  expect(verified(legacy)).toEqual(legacy);
  const id = installationIdForLicense(paidOrderLicenseId({ orderId: input.lease.orderId, environment: "sandbox" }));
  const profile = { ...legacy, version: 2 as const, installationId: id, oidc: {
    issuer: "https://idp.example.test/t/" + id, clientId: id + "-web", audience: installationAudience(id),
  } };
  expect(verified(profile)).toEqual(profile);
  expect(() => verified({ ...profile, version: 1 })).toThrow();
  expect(() => verified({ ...profile, oidc: { ...profile.oidc, audience: legacy.oidc.audience } })).toThrow();
  expect(() => verified({ ...profile, oidc: { ...profile.oidc, clientId: legacy.oidc.clientId } })).toThrow();
  expect(() => verified({ ...profile, oidc: { ...profile.oidc, issuer: legacy.oidc.issuer } })).toThrow();
}));
