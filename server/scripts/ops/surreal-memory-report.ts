import { readFile } from "node:fs/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";

const isoPrefix = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\s+/;
const statsRow = /^surrealdb\s+(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b)\s*\/\s*\d+(?:\.\d+)?\s*[kmgtpe]?i?b(?:\t(\d+|-))?$/i;
const unitMention = /\bsurrealdb\.service\b/i;
const oom = /\b(?:oom[ -]kill(?:er|ed)?|out of memory|killed process)\b/i;

type MemorySample = { at: string; rssBytes: number | null; podmanMemoryBytes: number };
type CaddySession = { startMs: number; endMs: number };
type Marker = { at: string; kind: "oom" | "restart" | "start" | "health-failure" };

function isoTime(ms: number): string | null {
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function timedLine(line: string): { at: string; message: string } | null {
  const prefix = isoPrefix.exec(line);
  const at = prefix && isoTime(Date.parse(prefix[1]));
  return at && prefix ? { at, message: line.slice(prefix[0].length) } : null;
}

function byTime(a: { at: string }, b: { at: string }): number {
  return a.at.localeCompare(b.at);
}

export function parseStats(input: string): MemorySample[] {
  const samples: MemorySample[] = [];
  for (const line of input.split("\n")) {
    const entry = timedLine(line.trim());
    if (!entry) continue;
    const row = statsRow.exec(entry.message);
    if (!row) continue;
    const [, quantity, unit, rss] = row;
    const power = " kmgtpe".indexOf(unit.length === 1 ? " " : unit[0].toLowerCase());
    const podmanMemoryBytes = Math.round(Number(quantity) * (unit.toLowerCase().includes("i") ? 1024 : 1000) ** power);
    const rssBytes = rss && rss !== "-" ? Number(rss) : null;
    if (!Number.isSafeInteger(podmanMemoryBytes) || (rssBytes !== null && !Number.isSafeInteger(rssBytes))) continue;
    samples.push({ at: entry.at, rssBytes, podmanMemoryBytes });
  }
  return samples.sort(byTime);
}

function jsonRecord(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    const entry: unknown = JSON.parse(line);
    return typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function journalEntry(line: string): { at: string; message: string; target: boolean } | null {
  const entry = timedLine(line);
  if (entry) {
    return { ...entry, target: unitMention.test(entry.message) || /\bsurrealdb\[\d+\]:/.test(entry.message) };
  }
  const fields = jsonRecord(line);
  const rawTime = fields?.__REALTIME_TIMESTAMP;
  if (!fields || typeof rawTime !== "string" || !/^\d+$/.test(rawTime) || typeof fields.MESSAGE !== "string") return null;
  const at = isoTime(Number(rawTime) / 1000);
  const target = ["UNIT", "_SYSTEMD_UNIT", "OBJECT_SYSTEMD_UNIT"].some((key) => fields[key] === "surrealdb.service")
    || fields.CONTAINER_NAME === "surrealdb" || fields.SYSLOG_IDENTIFIER === "surrealdb";
  return at === null ? null : { at, message: fields.MESSAGE, target };
}

export function parseJournal(input: string): Marker[] {
  const events: Marker[] = [];
  for (const line of input.split("\n")) {
    const entry = journalEntry(line.trim());
    if (!entry) continue;
    const { at, message, target } = entry;
    const clean = stripVTControlCharacters(message);
    const isSurreal = target || unitMention.test(clean);
    if (oom.test(clean) && (isSurreal || /(?:task=surreal(?:db)?[, ]|\(surreal(?:db)?\))/i.test(clean))) {
      events.push({ at, kind: "oom" });
    }
    if (isSurreal && /\b(?:scheduled restart job|restarting surrealdb)\b/i.test(clean)) {
      events.push({ at, kind: "restart" });
    }
    if (isSurreal && /(?:^|: )Started SurrealDB\b/i.test(clean)) {
      events.push({ at, kind: "start" });
    }
    if (/(?:^|[\s"'])\/(?:api\/)?health(?=$|[\s"'?])/i.test(clean)
      && /(?:\b(?:timed? out|timeout|connection refused|failed)\b|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status["']?\s*[:=]\s*)[45]\d\d\b|\bsurrealdb["']?\s*[:=]\s*["']?down\b)/i.test(clean)) {
      events.push({ at, kind: "health-failure" });
    }
  }
  return events.sort(byTime);
}

export function parseCaddyRpcSessions(input: string): CaddySession[] {
  const sessions: CaddySession[] = [];
  for (const line of input.split("\n")) {
    const entry = jsonRecord(line.trim());
    if (entry?.status !== 101 || typeof entry.ts !== "number" || typeof entry.duration !== "number") continue;
    const rawRequest = entry.request;
    if (typeof rawRequest !== "object" || rawRequest === null) continue;
    const request = rawRequest as Record<string, unknown>;
    if (request.method !== "GET" || typeof request.uri !== "string" || !/^\/rpc(?:\?|$)/.test(request.uri)) continue;
    const endMs = Math.round(entry.ts * 1000);
    const startMs = Math.round((entry.ts - entry.duration) * 1000);
    if (entry.duration <= 0 || !isoTime(startMs) || !isoTime(endMs) || startMs >= endMs) continue;
    sessions.push({ startMs, endMs });
  }
  return sessions;
}

export function buildReport(stats: string, journal: string, rpc = "") {
  const memorySeries = parseStats(stats);
  const events = parseJournal(journal);
  const caddySessions = parseCaddyRpcSessions(rpc);
  const starts = caddySessions.map(({ startMs }) => startMs).sort((a, b) => a - b);
  const ends = caddySessions.map(({ endMs }) => endMs).sort((a, b) => a - b);
  let startIndex = 0;
  let endIndex = 0;
  const alignment = memorySeries.map(({ at, rssBytes, podmanMemoryBytes }) => {
    const atMs = Date.parse(at);
    while (startIndex < starts.length && starts[startIndex] <= atMs) startIndex++;
    while (endIndex < ends.length && ends[endIndex] <= atMs) endIndex++;
    return {
      at, rssBytes, podmanMemoryBytes,
      caddyObservedConnections: caddySessions.length ? startIndex - endIndex : null,
    };
  });
  return { memorySeries, events, caddyClosedSessions: caddySessions.length, alignment };
}

function sparkline(values: (number | null)[]): string {
  const points = values.filter((value): value is number => value !== null);
  if (!points.length) return "无样本";
  const min = points.reduce((a, b) => Math.min(a, b));
  const max = points.reduce((a, b) => Math.max(a, b));
  return `\`${values.map((value) => value === null ? "·" : "▁▂▃▄▅▆▇█"[max === min ? 0 : Math.round(7 * (value - min) / (max - min))]).join("")}\`（${min}–${max} B）`;
}

export function renderMarkdown(report: ReturnType<typeof buildReport>): string {
  const { memorySeries, events, caddyClosedSessions, alignment } = report;
  return [
    "# SurrealDB 内存排查报告",
    "",
    "曲线按样本时间排序；字符等距不代表采样等间隔，`·` 表示缺测。",
    "",
    `- 进程 RSS：${sparkline(memorySeries.map(({ rssBytes }) => rssBytes))}`,
    `- Podman 容器内存用量（非 RSS）：${sparkline(memorySeries.map(({ podmanMemoryBytes }) => podmanMemoryBytes))}`,
    "",
    "## OOM、重启、启动及 /health 失败",
    "",
    "| 时间（UTC） | 事件 |",
    "| --- | --- |",
    ...events.map(({ at, kind }) => `| ${at} | ${kind} |`),
    ...(events.length === 0 ? ["| — | 未识别到事件 |"] : []),
    "",
    "## 内存与 RPC 连接数对齐",
    "",
    `Caddy 已结束的 RPC 会话共 ${caddyClosedSessions} 条；其重叠数不含导出时仍打开或未收录的连接，只是下界。`,
    "",
    "| 采样时间（UTC） | RSS（B） | 容器内存（B） | Caddy RPC 并发下界 |",
    "| --- | ---: | ---: | ---: |",
    ...alignment.map(({ at, rssBytes, podmanMemoryBytes, caddyObservedConnections }) =>
      `| ${at} | ${rssBytes ?? "—"} | ${podmanMemoryBytes} | ${caddyObservedConnections ?? "—"} |`),
    "",
  ].join("\n");
}

const usage = "用法：bun --no-env-file server/scripts/ops/surreal-memory-report.ts --stats <文件> --journal <文件> [--rpc <Caddy 日志>] [--format json|markdown]";

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        stats: { type: "string" },
        journal: { type: "string" },
        rpc: { type: "string" },
        format: { type: "string", default: "json" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(usage);
    } else {
      const { stats, journal, rpc, format } = values;
      if (!stats || !journal) throw new Error("必须提供 --stats 和 --journal 文件。");
      if (format !== "json" && format !== "markdown") throw new Error("--format 须为 json 或 markdown。");
      const inputs = await Promise.all([readFile(stats, "utf8"), readFile(journal, "utf8"), rpc ? readFile(rpc, "utf8") : ""]);
      const report = buildReport(...inputs);
      if (!report.memorySeries.length) throw new Error("未识别到带时区时间戳的 surrealdb 内存采样，请核对导出格式。");
      if (rpc && !report.caddyClosedSessions) console.error("未识别到已结束的 Caddy RPC 会话，请核对日志格式和覆盖时间。");
      process.stdout.write(format === "json" ? JSON.stringify(report, null, 2) + "\n" : renderMarkdown(report));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage);
    process.exitCode = 1;
  }
}
