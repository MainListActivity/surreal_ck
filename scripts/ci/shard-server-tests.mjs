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
 * 分配规则：少数已知长耗时文件按权重记账（实测秒数/2，见权重表注释），其余文件权重 1，
 * 贪心装箱到 n 个桶，保证重文件分散、桶间墙钟尽量均衡。分片在文件粒度正交，
 * 每个文件恰好落入一个桶——覆盖不重不漏（--check 硬断言）。
 */

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = fileURLToPath(new URL("../../server", import.meta.url));
const roots = ["src", "ai", "scripts/billing"];

/** 实测长耗时文件的权重（≈秒/2）。依据：真实时间型测试，墙钟不可压缩。 */
const WEIGHTS = new Map([
  ["src/routes/ai-stream-silence.test.ts", 63],   // 125s 真实静默 + 15s 迟到订阅
  ["src/routes/ai-stream.test.ts", 13],           // 26s 真实 25s 心跳实证
]);

/**
 * ffmpeg 亲和：存证/名册会议测试的视频 fixture 依赖系统 ffmpeg（质量门原在
 * 单 job 内全局 apt 安装）。分片后只有片 1 安装 ffmpeg，这些文件必须落在片 1——
 * 否则其他分片会因缺 ffmpeg 失败。片 1 墙钟本就被 125s 静默测试 dominate，
 *  affinity 对均衡影响最小。
 */
const EXTRA_SHARDS = new Map([
  ["src/integration-suites.test.ts", 2],
  ["src/test-kit/recovery-tikv.test.ts", 3],
  ["src/workspaces/template-parity-tikv.test.ts", 4],
]);

function pinnedShard(file, n) {
  // 整组真库用例各占一片，避开耗时最长的片 1；不计权重，其余文件的分配保持不变。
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
  const bins = Array.from({ length: n }, () => ({ weight: 0, files: [] }));
  // 重文件先分，再按字典序分其余——分配对输入枚举是确定性的。
  const weighted = [...files].sort((a, b) => (WEIGHTS.get(b) ?? 1) - (WEIGHTS.get(a) ?? 1) || a.localeCompare(b));
  for (const file of weighted) {
    const pin = pinnedShard(file, n);
    if (pin >= 1 && pin <= n) {
      bins[pin - 1].files.push(file);
      if (!EXTRA_SHARDS.has(file)) bins[pin - 1].weight += WEIGHTS.get(file) ?? 1;
      continue;
    }
    const lightest = bins.reduce((min, bin) => (bin.weight < min.weight ? bin : min), bins[0]);
    lightest.files.push(file);
    lightest.weight += WEIGHTS.get(file) ?? 1;
  }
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
    console.log(`  shard ${i + 1}: ${bin.files.length} 个文件，权重 ${bin.weight}`);
  }
  process.exit(0);
}

if (!Number.isInteger(args.shard) || args.shard < 1 || args.shard > args.of) {
  console.error("--shard 必须在 1..--of 之间");
  process.exit(2);
}
process.stdout.write(bins[args.shard - 1].files.join(" ") + "\n");
