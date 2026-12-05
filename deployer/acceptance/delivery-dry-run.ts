import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import { DELIVERY_ORDER_API, type DeliveryOrderView, type DeliveryState, type DeliveryUploadTicket } from "@surreal-ck/shared/delivery-order";
import { createDeliveryControlClient, createDeliveryUploadHandler } from "@surreal-ck/shared/delivery-upload-service";
import { authorization, clouds, fakeCloud, grants, orderId, otherOrder } from "../src/cloud/fixtures";
import { sshCloudHost } from "../src/cloud/host";
import { cloudIdentity } from "../src/cloud/identity";
import { cloudWorker } from "../src/cloud/worker";
import { generateLicenseKey, LicenseIssuer } from "../src/license";
import type { SshAudit } from "../src/ssh";
import { fakeSshHost, writeHostInputs } from "./delivery-dry-run-host";
import { runPullDryRun } from "./delivery-pull-upgrade-fixture";

class DryRunError extends Error {}

function requireCheck(ok: unknown, message: string): asserts ok {
  if (!ok) throw new DryRunError(message);
}

const fixtureEnv = { PATH: process.env.PATH };
const cloud = clouds.aws;

async function ready<T>(child: { exitCode: number | null }, read: () => Promise<T | undefined>, message: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (child.exitCode === null && Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(50);
  }
  throw new DryRunError(message);
}

async function runScenario(options: {
  scenario: "success" | "rollback" | "rhel"; id: string; root: string; url: string; token: string; agentSocket: string;
  issuer: LicenseIssuer; licenseKey: string;
}) {
  const { scenario, id, root, url, token, agentSocket, issuer, licenseKey } = options;
  const log = (event: string, info: object) => console.log(JSON.stringify({ scenario, event, ...info }));
  const orderPath = DELIVERY_ORDER_API + "/" + id;
  const inputRoot = join(root, "inputs");
  const orderDir = join(root, "orders", id);
  const vault = new DeliveryCredentialVault(join(root, "credentials"));
  const control = createDeliveryControlClient({ baseUrl: url, token, fetch: (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(5_000) }) });
  const upload = createDeliveryUploadHandler({ vault, control, allowedOrigin: "https://delivery-sandbox.example.test" });
  const request = async (path: string, method: string, body?: object) => {
    const response = await fetch(new URL(path, url), {
      method, redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    requireCheck(response.ok, `沙箱 ${method} ${path} 返回 ${response.status}`);
    return response;
  };
  const order = async (expected: DeliveryState, action: string, suffix = "", method = "GET", body?: object) => {
    const view = await (await request(orderPath + suffix, method, body)).json() as DeliveryOrderView;
    requireCheck(view.state === expected, "订单未到达预期状态：" + expected);
    log("order", { action, state: view.state });
    return view;
  };

  const host = fakeSshHost({ orderId: id, orderDir, agentSocket, failInstall: scenario === "rollback",
    rhel: scenario === "rhel", sshOpen: () => infra.sshOpen });
  const infra = fakeCloud(cloud, id, {
    onApply: ({ publicKey }) => host.authorize(publicKey),
    onCloseSsh: () => requireCheck(!host.keyPresent, "必须先撤销主机上的订单公钥"),
  });
  infra.session.console = host.console;
  const bystander = "other-order-disk";
  infra.insert(bystander, "disk", 1, id === orderId ? otherOrder : orderId);
  const foreignResource = infra.inventory.get(bystander);
  await writeHostInputs(inputRoot, id, licenseKey);
  const run = cloudWorker({
    authorization, stateDir: root, productionCidr: "203.0.113.8/32",
    vault, adapters: infra.adapters, provisioner: infra.provisioner, wait: async () => {},
    host: sshCloudHost(inputRoot, issuer, await cloudIdentity(root, {}), { execute: host.execute, agentSocket }),
    control: {
      ...control,
      claim: async input => {
        const lease = await control.claim(input);
        if (lease) log("lease", { stage: lease.stage, checkpoint: lease.checkpoint });
        return lease;
      },
      checkpoint: async (id, leaseId, result) => {
        const state = await control.checkpoint(id, leaseId, result);
        log("checkpoint", { result: result.kind, state, ...(result.kind === "failed" ? { code: result.code } : {}) });
        return state;
      },
    },
  });
  const work = async () => requireCheck(await run({ orderId: id }), "交付 worker 未写入检查点");
  const sshTrace = async (stage: "deploying" | "handover") => {
    const audit = await Bun.file(join(orderDir, (stage === "deploying" ? "install" : "revoke") + "-ssh-audit.json")).json() as SshAudit[];
    const progress = await Bun.file(join(orderDir, "progress.json")).json() as { steps: Record<string, string> };
    log("ssh", { stage, checkpoints: Object.keys(progress.steps),
      steps: audit.map(({ step, result }) => ({ step, result })), licenseInstalled: host.licenseInstalled });
  };

  await request("/fixtures/pay/" + id, "POST");
  await order("paid", "claim", "/claim", "POST", {});
  await order("credentials_pending", "select-cloud", "/cloud", "PUT", { cloud });
  const ticket = await (await request(orderPath + "/upload", "POST")).json() as DeliveryUploadTicket;
  const { roleArn } = grants.aws;
  const sandboxFetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => upload(new Request(input, init)),
    { preconnect: () => {} },
  );
  await submitCredential(ticket, { roleArn }, sandboxFetch);
  await order("credentials_pending", "upload");
  await work();
  const view = await (await request(orderPath, "GET")).json() as DeliveryOrderView;
  requireCheck(view.state === "plan_ready" && view.planHash, "预检未生成可确认的计划");
  requireCheck(infra.events.includes("permissions") && infra.events.includes("location") && infra.events.includes("quota")
    && !infra.events.includes("apply") && !await run({ orderId: id }), "预检未完成或确认前已允许开通资源");
  await order("consent_given", "confirm-plan", "/consent", "POST", {
    planHash: view.planHash, termsVersion: view.terms.version, termsHash: view.terms.hash,
  });
  await work();
  await work();
  await sshTrace("deploying");
  if (scenario === "rollback") await order("rolling_back", "request-rollback", "/recover", "POST", { mode: "rollback" });
  await work();
  if (scenario !== "rollback") await sshTrace("handover");

  const state = (await (await request(orderPath, "GET")).json() as DeliveryOrderView).state;
  const resources = [...infra.inventory.values()].filter(item => item.orderTag === id).length;
  const otherOrderIntact = foreignResource !== undefined && infra.inventory.get(bystander) === foreignResource;
  const credentialErased = !(await vault.list()).includes(ticket.credentialId);
  const agentKeyErased = Bun.spawnSync(["ssh-add", "-l"], {
    env: { ...fixtureEnv, SSH_AUTH_SOCK: agentSocket }, stdout: "ignore", stderr: "ignore",
  }).exitCode === 1;
  const localSshKeyErased = !await Bun.file(join(orderDir, "ssh.key")).exists()
    && !await Bun.file(join(orderDir, "ssh-key.enc")).exists();
  requireCheck(!infra.sshOpen && !host.keyPresent && credentialErased && otherOrderIntact && agentKeyErased && localSshKeyErased,
    "交付或回滚未清理访问权限，或影响其他订单");
  requireCheck(scenario !== "rollback" ? state === "completed" && host.licenseInstalled && resources > 0
    : state === "rolled_back" && !host.licenseInstalled && resources === 0, "终态、许可证或云资源不符合预期");
  log("result", { state, licenseInstalled: host.licenseInstalled, sshOpen: infra.sshOpen, orderKeyPresent: host.keyPresent,
    resources, otherOrderIntact, credentialErased, agentKeyErased, localSshKeyErased,
    ...(scenario === "rhel" ? { distributor: "rocky", runtime: "podman" } : {}) });
  if (scenario === "success") await runPullDryRun({ root, orderId: id, url, control, request, issuer, licenseKey, sshOpen: () => infra.sshOpen });
}

async function main() {
  process.umask(0o077);
  const root = await mkdtemp(join(tmpdir(), "sck-dry-run-"));
  try {
    const token = randomBytes(32).toString("hex");
    const readyFile = join(root, "ready");
    const agentSocket = join(root, "agent.sock");
    const sandbox = Bun.spawn([process.execPath, "run", "--no-env-file", "--preload", "./test/setup-env.ts", "./scripts/billing/delivery-sandbox.ts"], {
      cwd: fileURLToPath(new URL("../../server/", import.meta.url)),
      env: { ...fixtureEnv, SURREAL_BINARY: process.env.SURREAL_BINARY,
        DELIVERY_DRY_RUN_TOKEN: token, DELIVERY_DRY_RUN_READY_FILE: readyFile },
      stdin: "pipe", stdout: "ignore", stderr: "inherit",
    });
    try {
      const url = await ready(sandbox, async () => {
        const value = await Bun.file(readyFile).text().catch(() => undefined);
        return value && /^http:\/\/127\.0\.0\.1:\d+\n$/u.test(value) ? value.trim() : undefined;
      }, "沙箱未就绪；请检查 SURREAL_BINARY 是否指向公司 SurrealDB fork");
      const agent = Bun.spawn(["ssh-agent", "-D", "-a", agentSocket], {
        env: fixtureEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      try {
        await ready(agent, async () => Bun.spawnSync(["ssh-add", "-l"], {
          env: { ...fixtureEnv, SSH_AUTH_SOCK: agentSocket }, stdout: "ignore", stderr: "ignore",
        }).exitCode === 1 ? true : undefined, "独立 SSH agent 未就绪");
        const licenseKey = await generateLicenseKey(root);
        const issuer = new LicenseIssuer(root, createDeliveryControlClient({ baseUrl: url, token }));
        await runScenario({ scenario: "success", id: orderId, root, url, token, agentSocket, issuer, licenseKey });
        await runScenario({ scenario: "rollback", id: otherOrder, root, url, token, agentSocket, issuer, licenseKey });
        await runScenario({ scenario: "rhel", id: "txn_000000000000000000000000ad", root, url, token, agentSocket, issuer, licenseKey });
      } finally {
        agent.kill();
        await agent.exited;
      }
    } finally {
      await sandbox.stdin.end();
      const timeout = setTimeout(() => sandbox.kill(), 5_000);
      try { await sandbox.exited; } finally { clearTimeout(timeout); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof DryRunError ? error.message : "交付干跑失败，请检查本机依赖和最后一个检查点。");
  process.exitCode = 1;
}
