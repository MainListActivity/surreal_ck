#!/usr/bin/env node
/**
 * server 单测分片器（质量门并行化）。
 *
 * `server/package.json` 的 test 脚本等价于对以下根的递归 `*.test.ts` 枚举：
 *   - `server/src/`
 *   - `server/ai/`
 *   - `server/scripts/billing/`
 * （bun test 的 src 单星号与双星号两个 glob 合起来就是 src 递归；
 *   `./ai`、`./scripts/billing` 是目录递归。）
 *
 * 用法：
 *   node scripts/ci/shard-server-tests.mjs --shard <i> --of <n>   打印该分片的文件（空格分隔，相对于 server/）
 *   node scripts/ci/shard-server-tests.mjs --check --of <n>       校验 n 个分片的并集与完整枚举完全一致
 *
 * 固定依赖先计入负载，再按实测耗时从长到短分配。真实静默用例独立进程与片 1 并行。
 * 每个文件恰好落入一个桶——覆盖不重不漏（--check 硬断言）。
 */

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = fileURLToPath(new URL("../../server", import.meta.url));
const roots = ["src", "ai", "scripts/billing"];

// 三次主线 52931478703、52950757831、53007705478 的文件组起始时间差中位数。
// 同名子进程输出取较长的一组。低于一秒的长尾取均值（约 60ms）。
const WEIGHTS = new Map([
  ["ai/office/analyst-ddl.integration.test.ts", 19660],
  ["ai/office/employee-trigger-runtime.integration.test.ts", 9700],
  ["ai/office/employee-trigger-runtime.ver04.integration.test.ts", 13220],
  ["ai/office/employee-trigger-runtime.ver05.integration.test.ts", 10190],
  ["ai/office/employee-trigger-runtime.ver06-shutdown-gate.integration.test.ts", 16280],
  ["ai/office/employee-trigger-runtime.ver06.integration.test.ts", 5660],
  ["ai/office/office-request.integration.test.ts", 28500],
  ["ai/office/office-vertical.integration.test.ts", 17050],
  ["ai/office/qa-probe.integration.test.ts", 2490],
  ["ai/office/workspace-template-reapply.integration.test.ts", 2360],
  ["scripts/billing/paddle-hosted-price-map.test.ts", 3130],
  ["src/claims-portal/attachment-crash.integration.test.ts", 1720],
  ["src/claims-portal/progress.integration.test.ts", 66300],
  ["src/claims-portal/token-batch.integration.test.ts", 12360],
  ["src/content/parameterized-writes.integration.test.ts", 1100],
  ["src/content/reader.integration.test.ts", 5980],
  ["src/content/schema.integration.test.ts", 1040],
  ["src/content/search.integration.test.ts", 1570],
  ["src/db/employee-lifecycle.integration.test.ts", 4980],
  ["src/db/employee-retirement-receipt.integration.test.ts", 27020],
  ["src/db/entity-member-permissions.integration.test.ts", 6950],
  ["src/db/member-identity-guard.integration.test.ts", 4480],
  ["src/db/memory-surreal-fork-diagnostics.test.ts", 3640],
  ["src/db/migration-runner.test.ts", 14350],
  ["src/db/pro-trial-r2-migration.integration.test.ts", 3880],
  ["src/db/root-connection.test.ts", 7250],
  ["src/db/root-session-pool-live.integration.test.ts", 2010],
  ["src/db/schema-drift.integration.test.ts", 7550],
  ["src/db/surreal-4-upgrade.integration.test.ts", 6610],
  ["src/db/workbook-template-093-migration.integration.test.ts", 1740],
  ["src/db/workbook-template-contract.integration.test.ts", 16290],
  ["src/deploy/meeting-deploy-gate.test.ts", 2330],
  ["src/deploy/origin-release-bridge.test.ts", 22050],
  ["src/deploy/origin-release-ci.test.ts", 2150],
  ["src/deploy/origin-release-drift-preflight.test.ts", 2380],
  ["src/deploy/origin-release-faults.test.ts", 28380],
  ["src/deploy/origin-release-gate.test.ts", 10470],
  ["src/deploy/origin-release-lifecycle.test.ts", 25290],
  ["src/deploy/origin-verification-receipt.test.ts", 9060],
  ["src/deploy/origin-verification.test.ts", 11130],
  ["src/deploy/surrealdb-upgrade.test.ts", 7090],
  ["src/discover/discover.integration.test.ts", 3190],
  ["src/integration-suites.test.ts", 245390],
  ["src/internal-ai/endpoint-probe.test.ts", 5000],
  ["src/invitations/invitation-convergence.integration.test.ts", 2380],
  ["src/meeting/roster-recovery.test.ts", 27310],
  ["src/meeting/roster.integration.test.ts", 269110],
  ["src/meeting/sfu-restart-real.integration.test.ts", 11970],
  ["src/meeting/transcription.test.ts", 12620],
  ["src/observer-portal/portal.integration.test.ts", 13030],
  ["src/process-shutdown.test.ts", 1290],
  ["src/research/corpus-retrieval.integration.test.ts", 1560],
  ["src/research/platform-retrieval.eval.test.ts", 1920],
  ["src/resources/research-save-idempotency.integration.test.ts", 14660],
  ["src/resources/resource-item-evidence.integration.test.ts", 2670],
  ["src/rollout/batch-receipt.integration.test.ts", 3550],
  ["src/routes/ai-stream-silence.test.ts", 125020],
  ["src/routes/ai-stream.test.ts", 25030],
  ["src/routes/claims-portal.test.ts", 2180],
  ["src/routes/meeting-sfu.test.ts", 10200],
  ["src/routes/meeting-v2.test.ts", 2790],
  ["src/routes/resources-save-status.integration.test.ts", 2390],
  ["src/startup.test.ts", 3680],
  ["src/test-kit/recovery-tikv.test.ts", 521370],
  ["src/test-kit/service.integration.test.ts", 33720],
  ["src/test-kit/trial-ready-eligibility.integration.test.ts", 5310],
  ["src/test-subjects/preflight.integration.test.ts", 3160],
  ["src/test-subjects/reaper.integration.test.ts", 3450],
  ["src/test-subjects/registration-transaction.integration.test.ts", 3230],
  ["src/workspaces/business-export.integration.test.ts", 8530],
  ["src/workspaces/create-workspace.test.ts", 2420],
  ["src/workspaces/pro-trial-jobs.test.ts", 4010],
  ["src/workspaces/pro-trial.integration.test.ts", 72380],
  ["src/workspaces/pro-trial.test.ts", 6220],
  ["src/workspaces/provisioning-convergence.integration.test.ts", 4850],
  ["src/workspaces/template-pack-seeding.integration.test.ts", 7700],
  ["src/workspaces/template-parity-tikv.test.ts", 291240],
]);
const silence = "src/routes/ai-stream-silence.test.ts";
const weight = file => WEIGHTS.get(file) ?? 60;

// 三个独立集成套件分散到不同的机器，FFmpeg 仅在片 1 安装。
const EXTRA_SHARDS = new Map([
  ["src/integration-suites.test.ts", 2],
  ["src/test-kit/recovery-tikv.test.ts", 3],
  ["src/workspaces/template-parity-tikv.test.ts", 4],
]);

function pinnedShard(file, n) {
  if (file === silence) return 1;
  if (n >= 4 && EXTRA_SHARDS.has(file)) return EXTRA_SHARDS.get(file);
  if (/^src\/meeting\/(evidence|roster)/.test(file)) return 1;
  return 0;
}

function enumerateTestFiles() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".test.ts") && statSync(full).isFile()) {
        files.push(relative(serverRoot, full));
      }
    }
  };
  for (const root of roots) {
    walk(join(serverRoot, root));
  }
  return files.sort();
}

function shard(files, n) {
  // 片 1 额外安装 FFmpeg。3 次实际作业启动阶段与其它片相差约半分钟。
  const bins = Array.from({ length: n }, (_, i) => ({ weight: i === 0 ? 30000 : 0, files: [] }));
  const ordered = [...files].sort((a, b) =>
    Number(!!pinnedShard(b, n)) - Number(!!pinnedShard(a, n))
    || weight(b) - weight(a) || a.localeCompare(b));
  for (const file of ordered) {
    const pin = pinnedShard(file, n);
    const bin = pin ? bins[pin - 1] : bins.reduce((min, b) => b.weight < min.weight ? b : min);
    bin.files.push(file);
    if (file !== silence) bin.weight += weight(file);
  }
  bins[0].weight = Math.max(bins[0].weight, 30000 + weight(silence));
  return bins;
}

function parseArgs(argv) {
  const args = { of: 4 };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--shard") args.shard = Number(argv[++i]);
    else if (argv[i] === "--of") args.of = Number(argv[++i]);
    else if (argv[i] === "--check") args.check = true;
  }
  return args;
}

const args = parseArgs(process.argv);
if (!Number.isInteger(args.of) || args.of < 1) {
  console.error("--of 必须是正整数");
  process.exit(2);
}

const files = enumerateTestFiles();
const bins = shard(files, args.of);

if (args.check) {
  const union = bins.flatMap((bin) => bin.files).sort();
  const duplicates = union.length - new Set(union).size;
  const missing = files.filter((file) => !union.includes(file));
  if (duplicates > 0 || missing.length > 0 || union.length !== files.length) {
    console.error(`分片完整性失败：duplicates=${duplicates} missing=${missing.length} union=${union.length} total=${files.length}`);
    process.exit(1);
  }
  console.log(`分片完整性通过：${files.length} 个测试文件不重不漏分入 ${args.of} 片`);
  for (const [i, bin] of bins.entries()) {
    console.log(`  shard ${i + 1}: ${bin.files.length} 个文件，预计负载 ${Math.round(bin.weight / 1000)} 秒`);
  }
  process.exit(0);
}

if (!Number.isInteger(args.shard) || args.shard < 1 || args.shard > args.of) {
  console.error("--shard 必须在 1..--of 之间");
  process.exit(2);
}
process.stdout.write(bins[args.shard - 1].files.join(" ") + "\n");
