import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 需要真实数据库、但质量门没有单独列出的集成测试。每个文件用一套新的内存库在子进程里运行，
 * 要求零失败、零跳过，且通过数与登记一致；增减用例时同步改这里的数字。
 * W5 仅运行单库组，跨仓/浏览器用例还需要认证仓库。主机安装由 delivery-cloud 在容器中验证。
 * 不在此处的两个：workspace-selection-product-wire 需要认证仓库，evidence-recording 需要会议录制服务。
 */
const receipt = "server/src/workspaces/w5-selection-receipt-prototype";
const SUITES: Record<string, number> = {
  [receipt]: 6,
  "server/src/ai-allowance/service": 7,
  "server/src/quota/control-plane-store": 4,
  "server/src/quota/subscription-cascade": 6,
  "server/src/product-entitlement/store": 11,
  "server/src/invitations/invite-store": 4,
  "server/src/db/workbook-template-permissions": 2,
  "server/src/db/workbook-trash": 2,
  "server/src/db/resource-record-association": 1,
  "server/src/db/root-connection-recovery": 1,
  "server/src/internal-ai/free-quota": 11,
  "server/src/internal-ai/identity": 1,
  "server/src/internal-ai/registration": 22,
  "server/src/internal-ai/store": 14,
  "server/src/internal-ai/window": 15,
  "server/src/ops/endpoint-probe-temporary-grant": 9,
  "server/src/ops/platform-operators": 3,
  "server/src/ops/pro-trial-observation": 3,
  "server/src/ops-autonomy/store": 1,
  "server/src/ops-follow-up/store": 1,
  "server/src/ops-proposal/store": 1,
  "server/src/ops-run/store": 2,
  "server/src/content/migrate-legacy": 2,
  "server/src/content/store": 3,
  "server/src/content/publication-atomicity": 7,
  "server/src/funnel/funnel-event": 2,
  "server/src/funnel/funnel-event-r4": 5,
  "server/src/activation-summary/store": 1,
  "server/src/platform/secret-store": 1,
  "server/src/platform/configuration-publication": 5,
  "server/src/release-acceptance/native-quota-cross-repo": 2,
  "server/src/rollout/store": 1,
  "server/ai/mastra/tools/navigation-tools": 4,
  "shared/src/native-quota/control-plane-schema.cli": 3,
  "shared/src/resource-quota.cli": 4,
  "web/src/lib/bankruptcy-claims-template-pack": 4,
  "web/src/lib/data-check-runtime": 2,
  "web/src/lib/import-batch": 1,
  "web/src/lib/member-team-joint": 1,
  "web/src/lib/surreal-transaction": 1,
  "web/src/lib/workbook-lifecycle": 1,
  "web/src/lib/workbook-quota-precheck": 6,
  "web/src/lib/workbook-template-instantiation": 15,
};
const SWITCHES = [
  "TESTS", "CONTROL_PLANE_TESTS", "QUOTA_LIFECYCLE_TESTS", "PRODUCT_ENTITLEMENT_TESTS", "INVITE_STORE_TESTS",
  "SYSTEM_SCHEMA_TESTS", "QUOTA_TESTS", "ROOT_CONNECTION_TESTS", "PLATFORM_OPERATOR_LIST_TESTS",
  "ENDPOINT_PROBE_TEMPORARY_GRANT_TESTS", "PRO_TRIAL_TESTS", "AUTONOMY_TESTS", "FOLLOW_UP_TESTS", "PROPOSAL_TESTS",
  "OPS_RUN_TESTS", "ACTIVATION_SUMMARY_TESTS", "SECRET_STORE_TESTS", "ROLLOUT_TESTS", "NAVIGATION_TOOLS_TESTS",
  "IMPORT_TESTS", "JOINT_ACCEPTANCE",
].map((name) => [`RUN_LOCAL_SURREALDB_${name}`, "1"]);
const PORT = 8000;
const root = new URL("../../", import.meta.url).pathname;
const binary = process.env.SURREAL_BINARY;
let home = "";

beforeAll(async () => {
  if (!binary && process.env.GITHUB_WORKFLOW === "Quality gate") throw new Error("质量门缺少测试数据库");
  if (!binary) return;
  // 部分用例从 PATH 或 ~/.surrealdb 查找引擎，统一指向本次安装的版本。
  home = await mkdtemp(join(tmpdir(), "surreal-ck-suites-"));
  await mkdir(join(home, ".surrealdb"));
  await symlink(binary, join(home, ".surrealdb/surreal"));
});
afterAll(async () => { if (home) await rm(home, { recursive: true, force: true }); });

test.skipIf(!binary).each(Object.entries(SUITES))("%s：%d 条全部通过", async (suite, count) => {
  const file = `${suite}.integration.test.ts`;
  const [pkg, ...rest] = file.split("/");
  const database = Bun.spawn(
    [binary!, "start", "--no-banner", "--log", "none", "--allow-all", "--bind", `127.0.0.1:${PORT}`, "--user", "root", "--pass", "root", "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  try {
    for (let i = 0; !(await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false)); i += 1) {
      if (i === 100 || database.exitCode !== null) throw new Error("database not ready");
      await Bun.sleep(100);
    }
    const defined = await fetch(`http://127.0.0.1:${PORT}/sql`, {
      method: "POST", body: "DEFINE NAMESPACE IF NOT EXISTS main;",
      headers: { Accept: "application/json", Authorization: `Basic ${btoa("root:root")}` },
    });
    expect(defined.ok).toBe(true);
    const shared = (await readFile(join(root, file), "utf8")).includes('LOCAL_SURREAL_URL ?? "ws');
    const child = Bun.spawn(
      [process.execPath, "test", `./${rest.join("/")}`, ...(suite === receipt ? ["-t", "^(?!两套独立真实存储|Chromium 隔离写重发)"] : []), ...(pkg === "server" ? ["--preload", "./test/setup-env.ts"] : []), "--timeout", "120000"],
      {
        cwd: join(root, pkg!),
        env: {
          ...process.env, ...Object.fromEntries(SWITCHES), HOME: home, PATH: `${home}/.surrealdb:${process.env.PATH}`,
          RUN_LOCAL_SURREALDB_W5_RECEIPT_PROTOTYPE: "1",
          RUN_INTERNAL_AI_FORK_TESTS: "1", RUN_LOCAL_PLATFORM_CONTENT_TESTS: "1", RUN_NATIVE_QUOTA_PLATFORM_CONTENT_TESTS: "1",
          RUN_NATIVE_QUOTA_CROSS_REPO_E2E: "1", NATIVE_QUOTA_E2E_REQUIRE_VANILLA: "0",
          ...(shared ? { LOCAL_SURREAL_URL: `ws://127.0.0.1:${PORT}/rpc` } : {}),
        },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      },
    );
    const text = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("\n");
    const total = (kind: string) => Number(new RegExp(`^\\s*(\\d+) ${kind}$`, "mu").exec(text)?.[1] ?? 0);
    const result = { exit: await child.exited, pass: total("pass"), skip: total("skip") };
    if (result.exit !== 0 || result.pass !== count || result.skip) console.info(text);
    expect(result).toEqual({ exit: 0, pass: count, skip: 0 });
  } finally {
    database.kill();
    await database.exited;
  }
}, 180_000);
