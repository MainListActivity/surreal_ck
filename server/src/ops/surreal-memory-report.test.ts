import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReport,
  parseCaddyRpcSessions,
  parseJournal,
  parseStats,
  renderMarkdown,
} from "../../scripts/ops/surreal-memory-report";

const stats = [
  "2026-12-03T00:02:00Z\tsurrealdb\t2.5GB / 6.44GB",
  "2026-12-03T08:00:15+0800\tsurrealdb\t1.5GiB / 6 GiB\t1073741824",
  "2026-12-03T00:00:30Z\tother-db\t2GB / 6.44GB\t100",
  "surrealdb\t3GB / 6.44GB",
  "2026-12-03T00:00:45Z\tsurrealdb\t250MB / 6.44GB\t-",
  "2026-12-03T00:00:50Z\tsurrealdb\t251MB / 6.44GB\t0",
].join("\n");

function journalLine(at: string, MESSAGE: string, metadata: Record<string, string> = {}): string {
  return JSON.stringify({ __REALTIME_TIMESTAMP: String(Date.parse(at) * 1000), MESSAGE, ...metadata });
}

const journal = [
  "2026-12-03T00:00:20.250000+0000 host kernel: Memory cgroup out of memory: Killed process 1234 (surreal) total-vm:123kB",
  journalLine("2026-12-03T00:00:21Z", "surrealdb.service: Scheduled restart job, restart counter is at 1.", { UNIT: "surrealdb.service" }),
  journalLine("2026-12-03T00:00:22Z", "Started SurrealDB.", { UNIT: "surrealdb.service" }),
  "2026-12-03T00:00:23Z host probe[123]: GET /health status=503",
  "2026-12-03T00:00:24Z host kernel: Out of memory: Killed process 4321 (other-db)",
  "2026-12-03T00:00:25Z host probe[123]: GET /health status=200",
  "2026-12-03T00:00:26Z host systemd[1]: Started Other database.",
  '{"__REALTIME_TIMESTAMP": "invalid", "MESSAGE": "surrealdb.service: OOM killed"}',
].join("\n");

function caddyLine(end: string, duration: number, status = 101, uri = "/rpc", method = "GET"): string {
  return JSON.stringify({
    level: "info", ts: Date.parse(end) / 1000, logger: "http.log.access.log0", msg: "handled request",
    request: { method, uri, proto: "HTTP/1.1" }, duration, status,
  });
}

const rpc = [
  caddyLine("2026-12-03T00:01:15.501Z", 60.501, 101, "/rpc?ns=main"),
  caddyLine("2026-12-03T00:00:45Z", 35.5),
  caddyLine("2026-12-03T00:00:40Z", 32, 200, "/rpc", "POST"),
  caddyLine("2026-12-03T00:00:40Z", 32, 502),
  caddyLine("2026-12-03T00:00:40Z", 32, 101, "/rpc-other"),
  caddyLine("2026-12-03T00:00:40Z", -1),
  '{"ts":',
].join("\n");

test("依时间解析 Podman SI/IEC 内存，并保留独立 RSS 值或缺测", () => {
  expect(parseStats(stats)).toEqual([
    { at: "2026-12-03T00:00:15.000Z", podmanMemoryBytes: 1610612736, rssBytes: 1073741824 },
    { at: "2026-12-03T00:00:45.000Z", podmanMemoryBytes: 250000000, rssBytes: null },
    { at: "2026-12-03T00:00:50.000Z", podmanMemoryBytes: 251000000, rssBytes: 0 },
    { at: "2026-12-03T00:02:00.000Z", podmanMemoryBytes: 2500000000, rssBytes: null },
  ]);
});

test("识别 SurrealDB 的 OOM、重启和启动，以及日志记录的健康失败", () => {
  expect(parseJournal(journal)).toEqual([
    { at: "2026-12-03T00:00:20.250Z", kind: "oom" },
    { at: "2026-12-03T00:00:21.000Z", kind: "restart" },
    { at: "2026-12-03T00:00:22.000Z", kind: "start" },
    { at: "2026-12-03T00:00:23.000Z", kind: "health-failure" },
  ]);
});

test("按 Caddy WebSocket 结束时间和时长重建连接区间，并按采样时点计算并发下界", () => {
  const report = buildReport(stats, journal, rpc);
  expect(parseCaddyRpcSessions(rpc)).toEqual([
    { startMs: Date.parse("2026-12-03T00:00:15Z"), endMs: Date.parse("2026-12-03T00:01:15.501Z") },
    { startMs: Date.parse("2026-12-03T00:00:09.500Z"), endMs: Date.parse("2026-12-03T00:00:45Z") },
  ]);
  expect(report.caddyClosedSessions).toBe(2);
  expect(report.alignment.map(({ caddyObservedConnections }) => caddyObservedConnections)).toEqual([2, 1, 1, 0]);
  expect(buildReport(stats, journal).alignment.every(({ caddyObservedConnections }) => caddyObservedConnections === null)).toBe(true);
  expect(renderMarkdown(report)).toContain("进程 RSS：`█·▁·`");
  expect(renderMarkdown(report)).toContain("| 2026-12-03T00:00:50.000Z | 0 | 251000000 | 1 |");
});

let tempDir: string | undefined;
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

test("CLI 读取合成文件，同样支持 JSON 和 Markdown，并拒绝无时间戳采样", () => {
  tempDir = mkdtempSync(join(tmpdir(), "surreal-memory-report-"));
  const statsPath = join(tempDir, "podman stats.txt");
  const journalPath = join(tempDir, "journal.jsonl");
  const rpcPath = join(tempDir, "rpc-access.jsonl");
  writeFileSync(statsPath, stats);
  writeFileSync(journalPath, journal);
  writeFileSync(rpcPath, rpc);
  const run = (...args: string[]) => Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "../../scripts/ops/surreal-memory-report.ts"),
    "--stats", statsPath, "--journal", journalPath, "--rpc", rpcPath,
    ...args,
  ]);
  const report = buildReport(stats, journal, rpc);
  const json = run();
  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout.toString())).toEqual(report);
  const markdown = run("--format", "markdown");
  expect(markdown.exitCode).toBe(0);
  expect(markdown.stdout.toString()).toBe(renderMarkdown(report));
  writeFileSync(statsPath, "surrealdb\t3GB / 6.44GB");
  const invalid = run();
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stderr.toString()).toContain("未识别到带时区时间戳");
});
