import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

// 生产主机事实（2026-12-09 负责人只读查得）：Ubuntu 22.04.5、systemd 249、podman 3.4.4、
// Python 3.10.12、bun 有；node 无、jq 无。本测试锁定会因此在主机失败的写法，防止回归。
// 背景：systemd 249 的 journalctl --since/--until 不接受 ISO 的 T/Z/offset 形式
// （如 2026-12-09T00:36:21Z 或 date -Is 的输出），必须用 `+%F %T` 格式并配 --utc。

const runbooksDir = new URL("../../docs/runbooks/", import.meta.url).pathname;

function codeBlocks(file: string): string {
  const text = readFileSync(`${runbooksDir}${file}`, "utf8");
  const blocks = [...text.matchAll(/```(?:bash|sh|shell)?\n([\s\S]*?)```/g)].map((m) => m[1]);
  // 代码块外的行内命令同样扫描：主机命令常以行内代码给出，统一按全文+代码块处理
  return `${text}\n${blocks.join("\n")}`;
}

const files = readdirSync(runbooksDir).filter((f) => f.endsWith(".md"));

test("runbook 主机命令不得调用 jq（主机未安装；gh api --jq 是 gh 内建不算）", () => {
  const offenders: string[] = [];
  for (const file of files) {
    const lines = codeBlocks(file).split("\n");
    lines.forEach((line, i) => {
      // 命令位置的 jq：行首（允许 sudo/缩进）、管道后、&&/; 后；排除 gh 的 --jq 标志
      if (/(?:^|\s|[(|;&])(?:sudo\s+)?jq\s+-|(?:^|\s|[(|;&])(?:sudo\s+)?jq\s*['"{[]/.test(line) && !line.includes("--jq")) {
        offenders.push(`${file}:${i + 1} ${line.trim().slice(0, 80)}`);
      }
    });
  }
  expect(offenders).toEqual([]);
});

test("runbook 不得使用 journalctl 无法解析的时间格式（date -Is、%FT%T 喂给 journal）", () => {
  const offenders: string[] = [];
  for (const file of files) {
    const lines = codeBlocks(file).split("\n");
    lines.forEach((line, i) => {
      if (/date\s+(-u\s+)?(-Is\b|--iso=seconds\b)/.test(line)) {
        offenders.push(`${file}:${i + 1} date -Is 输出带 T 与 offset，systemd 249 journalctl 无法解析: ${line.trim().slice(0, 80)}`);
      }
      // %FT%T 只在喂给 journalctl --since/--until 的变量或 journalctl 命令行上有害；
      // 采样数据文件的时间戳（如 surrealdb-stats.tsv 的 at 列）必须保留 ISO-T，报告解析器依赖它。
      if (/%FT%T/.test(line) && (/^(?:\s*)(?:since|until|changed_at)=/.test(line) || /journalctl/.test(line))) {
        offenders.push(`${file}:${i + 1} %FT%T 带 T，不得用于 journalctl 时间: ${line.trim().slice(0, 80)}`);
      }
    });
  }
  expect(offenders).toEqual([]);
});

test("runbook 与主机脚本不得使用 podman 4+ 特性或 node（主机 podman 3.4.4、无 node）", () => {
  const offenders: string[] = [];
  for (const file of files) {
    const lines = codeBlocks(file).split("\n");
    lines.forEach((line, i) => {
      if (/podman\s+(update|secret|machine|compose)\b/.test(line)) {
        offenders.push(`${file}:${i + 1} podman 4+ 子命令: ${line.trim().slice(0, 80)}`);
      }
      // platform-content-local-runner 是操作者本机文档，不在主机执行，豁免 node 检查
      if (file !== "platform-content-local-runner.md" && /(?:^|\s|[(|;&])(?:sudo\s+)?node\s+\S/.test(line) && !line.includes("node_modules")) {
        offenders.push(`${file}:${i + 1} node 调用（主机无 node）: ${line.trim().slice(0, 80)}`);
      }
    });
  }
  expect(offenders).toEqual([]);
});

test("主机执行脚本不得依赖 jq / node / podman 4+（scripts/deploy 主机侧 shell）", () => {
  // origin-release.sh / origin-pre-start*.sh / render-surrealdb-dropin 配套脚本在生产主机执行；
  // CI 门（release-target-gate、frontend-recovery-gate、origin-release-ci）在 Actions runner 执行，runner 自带 jq，不豁免但必须人工注意。
  const hostScripts = [
    "scripts/deploy/origin-release.sh",
    "scripts/deploy/origin-pre-start.sh",
    "scripts/deploy/origin-pre-start-check.sh",
    "scripts/deploy/surrealdb-blue-green.sh",
  ];
  const offenders: string[] = [];
  for (const rel of hostScripts) {
    const path = new URL(`../../${rel}`, import.meta.url).pathname;
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, i) => {
      if (/(?:^|\s|[(|;&])(?:sudo\s+)?jq\s+-/.test(line) && !line.includes("--jq")) {
        offenders.push(`${rel}:${i + 1} jq: ${line.trim().slice(0, 80)}`);
      }
      if (/(?:^|\s|[(|;&])node\s+\S/.test(line)) {
        offenders.push(`${rel}:${i + 1} node: ${line.trim().slice(0, 80)}`);
      }
      if (/podman\s+(update|secret|machine)\b/.test(line)) {
        offenders.push(`${rel}:${i + 1} podman 4+: ${line.trim().slice(0, 80)}`);
      }
    });
  }
  expect(offenders).toEqual([]);
});
