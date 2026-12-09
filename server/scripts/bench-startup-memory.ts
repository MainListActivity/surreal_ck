import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DateTime, StringRecordId, Surreal } from "surrealdb";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";

type MemorySample = {
  phase: string;
  at: string;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  arrayBufferBytes: number;
  jscHeapSizeBytes: number;
  jscHeapCapacityBytes: number;
  jscExtraMemoryBytes: number;
  jscObjectCount: number;
  jscProtectedObjectCount: number;
  jscCurrentBytes: number;
  jscPeakBytes: number;
  objectTypeCounts?: Record<string, number>;
};

type ScenarioResult = {
  workspaces: number;
  startedAt: string;
  listeningAt?: string;
  startupMs?: number;
  peakRssBytes: number;
  peakHeapUsedBytes: number;
  steadyRssBytes: number;
  finalRssBytes: number;
  samples: MemorySample[];
  logPath: string;
};

const binaryDefault = "/home/ubuntu/surreal-cli/surreal";

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function integerOption(name: string, fallback: number): number {
  const value = Number(argValue(name));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function mib(bytes: number): number {
  return Math.round(bytes / 1024 / 1024 * 10) / 10;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

async function waitReady(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(" SurrealDB fork 未就绪".trim());
}

async function applyPlatformContentSchema(db: Surreal, namespace: string): Promise<number> {
  await db.query(`USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS platform_content;`).collect();
  await db.use({ namespace, database: "platform_content" });
  const scripts = await loadPlatformContentScripts();
  for (const script of scripts) await db.query(script.sql).collect();
  const version = scripts.at(-1)?.version ?? scripts.length;
  await db.query(
    "UPSERT platform_content_schema_version:current CONTENT { version: $version, applied_at: time::now() };",
    { version },
  ).collect();
  await db.use({ namespace, database: "_system" });
  return version;
}

const LEGACY_CONTENT_TABLES = [
  "content_source", "source_license_revision", "content_item", "content_source_record",
  "content_version", "legal_article_version", "content_citation", "citation_resolution",
  "cites_article", "cites_legislation", "ingestion_batch", "ingestion_entry",
  "validation_revision", "publication_request", "publication_item_result", "publication_event",
  "content_publication_projection", "platform_content_audit_event",
] as const;

async function seedLegacyContentCorpus(db: Surreal, namespace: string, megabytes: number): Promise<{ rows: number; bytes: number }> {
  if (megabytes <= 0) return { rows: 0, bytes: 0 };
  const targetBytes = megabytes * 1024 * 1024;
  const rowBodyBytes = 16 * 1024;
  const rows = Math.max(1, Math.ceil(targetBytes / rowBodyBytes));
  const body = "法".repeat(rowBodyBytes / 3);
  const fixed = new DateTime(new Date("2026-01-01T00:00:00.000Z"));
  const legacyDefinitions = LEGACY_CONTENT_TABLES.map((table) => `DEFINE TABLE IF NOT EXISTS ${table} SCHEMALESS;`).join("\n");
  await db.use({ namespace, database: "_system" });
  await db.query(legacyDefinitions).collect();
  for (let start = 0; start < rows; start += 20) {
    const batch = Array.from({ length: Math.min(20, rows - start) }, (_, offset) => {
      const index = start + offset;
      return {
        id: new StringRecordId(`content_version:cv_${String(index).padStart(8, "0")}`),
        public_id: `cv-${index}`,
        item: new StringRecordId(`content_item:item_${index}`),
        revision: 1,
        version_label: "v1",
        source: new StringRecordId("content_source:bench"),
        source_url: "https://example.invalid/source",
        source_record_key: `record-${index}`,
        fetched_at: fixed,
        published_at: fixed,
        updated_at_source: fixed,
        published_on: "2026-01-01",
        updated_on: "2026-01-01",
        source_date_text: "2026-01-01",
        title: `合成法律文本 ${index}`,
        body_text: `${index}:${body}`,
        body_sha256: `${String(index).padStart(8, "0")}00000000000000000000000000000000000000000000000000000000`,
        source_form: "full_text",
        evidence: [],
        field_issues: [],
        processing: {},
        content_kind_payload: { legislation: { versionResolution: "resolved", effectiveOn: "2026-01-01" } },
        received_at: fixed,
        created_by_subject: "startup-memory-bench",
        created_at: fixed,
      };
    });
    await db.use({ namespace, database: "_system" });
    await db.query("INSERT INTO content_version $rows;", { rows: batch }).collect();
    await db.use({ namespace, database: "platform_content" });
    await db.query("INSERT INTO content_version $rows;", { rows: batch }).collect();
  }
  await db.use({ namespace, database: "platform_content" });
  await db.upsert(new StringRecordId("content_migration_state:legacy")).content({
    source_database: "_system",
    verified_at: fixed,
    summary: { content_version: rows },
  });
  await db.use({ namespace, database: "_system" });
  return { rows, bytes: rows * (rowBodyBytes + 512) };
}

async function applySystemSchema(db: Surreal): Promise<number> {
  const directory = new URL("../../shared/sql/system/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => /^\d{3}-.+\.surql$/u.test(name)).sort();
  const scripts = await Promise.all(names.map((name) => readFile(new URL(name, directory), "utf8")));
  await db.query(scripts.join("\n\n")).collect();
  const version = names.length;
  await db.query(
    "UPSERT _system_schema_version:current CONTENT { version: $version, applied_at: time::now() };",
    { version },
  ).collect();
  return version;
}

async function workspaceTableNames(): Promise<string[]> {
  const directory = new URL("../../shared/sql/workspace-template/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => /^\d{3}-.+\.surql$/u.test(name)).sort();
  const tables = new Set<string>();
  for (const name of names) {
    const sql = await readFile(new URL(name, directory), "utf8");
    for (const match of sql.matchAll(/DEFINE\s+TABLE\s+(?:OVERWRITE\s+|IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/giu)) {
      tables.add(match[1]!);
    }
  }
  tables.delete("schema_version");
  return [...tables].sort();
}

function workspaceFixtureSql(tables: readonly string[], schemaVersion: number): string {
  const definitions = tables.map((table) => `DEFINE TABLE ${table} SCHEMAFULL;`).join("\n");
  return `
${definitions}
DEFINE FUNCTION OVERWRITE fn::current_user() -> option<record<user>> { RETURN NONE; } PERMISSIONS FULL;
DEFINE FIELD OVERWRITE created_by ON TABLE research_session TYPE record<user> DEFAULT fn::current_user();
CREATE schema_version:current CONTENT { version: ${schemaVersion}, applied_at: time::now() };
`;
}

async function seedSyntheticWorkspaces(db: Surreal, count: number, namespace: string): Promise<void> {
  const tables = await workspaceTableNames();
  const fixtureSql = workspaceFixtureSql(tables, 96);
  const chunkSize = 25;
  for (let start = 0; start < count; start += chunkSize) {
    const end = Math.min(start + chunkSize, count);
    const databaseDefs = Array.from({ length: end - start }, (_, index) => `DEFINE DATABASE IF NOT EXISTS ws_bench_${start + index};`).join("\n");
    await db.query(`USE NS ${namespace} DB _system;\n${databaseDefs}`).collect();
    for (let index = start; index < end; index += 1) {
      await db.use({ namespace, database: `ws_bench_${index}` });
      await db.query(fixtureSql).collect();
    }
    await db.use({ namespace, database: "_system" });
    const rows = Array.from({ length: end - start }, (_, offset) => {
      const index = start + offset;
      return {
        db_name: `ws_bench_${index}`,
        owner_subject: "startup-memory-bench",
        slug: `bench-${index}`,
        name: `Bench ${index}`,
        status: "provisioning",
        quota_migration_state: "cleanup_done",
      };
    });
    await db.query("INSERT INTO workspace $rows;", { rows }).collect();
  }
}

async function activateWorkspaceRange(db: Surreal, count: number, active: number): Promise<void> {
  const statements = Array.from({ length: count }, (_, index) => `
    UPDATE workspace SET status = "${index < active ? "active" : "provisioning"}", updated_at = time::now()
      WHERE db_name = "ws_bench_${index}";
  `).join("\n");
  await db.query(statements).collect();
}

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true });
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline < 0) break;
      onLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
    }
  }
  buffered += decoder.decode();
  if (buffered.trim()) onLine(buffered);
}

function parseMemoryLine(line: string): MemorySample | undefined {
  const marker = "[memory-profile] ";
  const index = line.indexOf(marker);
  if (index < 0) return undefined;
  try {
    return JSON.parse(line.slice(index + marker.length)) as MemorySample;
  } catch {
    return undefined;
  }
}

async function runScenario(input: {
  workspaces: number;
  namespace: string;
  surrealUrl: string;
  surrealUser: string;
  surrealPass: string;
  durationMs: number;
  outputDir: string;
}): Promise<ScenarioResult> {
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  reservation.stop(true);
  const startedAt = new Date();
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "development",
    HOST: "127.0.0.1",
    PORT: String(port),
    SERVER_BACKGROUND_WORKERS: "on",
    STARTUP_MEMORY_PROFILE: "1",
    STARTUP_MEMORY_PROFILE_INTERVAL_MS: "100",
    SURREAL_URL: input.surrealUrl,
    SURREAL_NS: input.namespace,
    SURREAL_ROOT_USER: input.surrealUser,
    SURREAL_ROOT_PASS: input.surrealPass,
    OIDC_ISSUER: "http://127.0.0.1:9/t/ck",
    OIDC_JWKS_URL: "http://127.0.0.1:9/jwks",
    OIDC_AUDIENCE: "startup-memory-bench",
    IDP_HOOK_SECRET: "startup-memory-bench-hook",
    CONTENT_PUBLISHER_SECRET: "startup-memory-bench-content-publisher-secret",
    MASTRA_TELEMETRY_DISABLED: "1",
  };
  const child = Bun.spawn([process.execPath, "--no-env-file", "server/src/index.ts"], {
    cwd: process.cwd(),
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const samples: MemorySample[] = [];
  const rawLines: string[] = [];
  let listeningAt: Date | undefined;
  let shuttingDown = false;
  const onLine = (line: string) => {
    rawLines.push(line);
    if (line.includes("[server] shutting down")) shuttingDown = true;
    const sample = parseMemoryLine(line);
    if (!sample || shuttingDown) return;
    samples.push(sample);
    if (sample.phase === "listening") listeningAt = new Date(sample.at);
  };
  const stdoutTask = readLines(child.stdout, onLine);
  const stderrTask = readLines(child.stderr, onLine);

  const hardDeadline = Date.now() + input.durationMs + 30_000;
  while (!listeningAt && Date.now() < hardDeadline && child.exitCode === null) {
    await Bun.sleep(50);
  }
  if (!listeningAt) {
    child.kill("SIGKILL");
    await child.exited;
    await Promise.allSettled([stdoutTask, stderrTask]);
    throw new Error(`server 未进入 listening；日志尾部：\n${rawLines.slice(-30).join("\n")}`);
  }
  while (Date.now() - listeningAt.getTime() < input.durationMs && child.exitCode === null) {
    await Bun.sleep(100);
  }
  if (child.exitCode === null) child.kill("SIGTERM");
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(10_000).then(() => false),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await Promise.allSettled([stdoutTask, stderrTask]);

  const logPath = join(input.outputDir, `startup-memory-${input.workspaces}.log`);
  await mkdir(input.outputDir, { recursive: true });
  await writeFile(logPath, rawLines.join("\n"), "utf8");
  const runtimeSamples = samples.filter((sample) => sample.phase === "runtime");
  const tailRuntime = runtimeSamples.slice(-Math.max(1, Math.floor(runtimeSamples.length / 5)));
  const peakRssBytes = Math.max(...samples.map((sample) => sample.rssBytes), 0);
  const peakHeapUsedBytes = Math.max(...samples.map((sample) => sample.heapUsedBytes), 0);
  return {
    workspaces: input.workspaces,
    startedAt: startedAt.toISOString(),
    listeningAt: listeningAt.toISOString(),
    startupMs: listeningAt.getTime() - startedAt.getTime(),
    peakRssBytes,
    peakHeapUsedBytes,
    steadyRssBytes: median(tailRuntime.map((sample) => sample.rssBytes)),
    finalRssBytes: samples.at(-1)?.rssBytes ?? 0,
    samples,
    logPath,
  };
}

function summarizePhaseDeltas(samples: MemorySample[]) {
  const phases = samples.filter((sample) => sample.phase !== "runtime");
  const output: Array<Record<string, unknown>> = [];
  let previous: MemorySample | undefined;
  for (const sample of phases) {
    output.push({
      phase: sample.phase,
      rssMiB: mib(sample.rssBytes),
      deltaMiB: previous ? mib(sample.rssBytes - previous.rssBytes) : 0,
      heapUsedMiB: mib(sample.heapUsedBytes),
      heapDeltaMiB: previous ? mib(sample.heapUsedBytes - previous.heapUsedBytes) : 0,
      objects: sample.jscObjectCount,
      objectDelta: previous ? sample.jscObjectCount - previous.jscObjectCount : 0,
    });
    previous = sample;
  }
  return output;
}

const sizes = (argValue("sizes") ?? "50").split(",").map(Number).filter((value) => Number.isSafeInteger(value) && value > 0);
const durationMs = integerOption("duration-ms", 15_000);
const contentMegabytes = integerOption("content-mb", 0);
const outputDir = argValue("output") ?? `.scratch/startup-memory/${new Date().toISOString().replaceAll(":", "").replaceAll(".", "-")}`;
const binary = argValue("binary") ?? binaryDefault;
if (sizes.length === 0 || sizes.some((size) => size > 5000)) {
  throw new Error("用法：bun --no-env-file server/scripts/bench-startup-memory.ts --sizes 50,200,500 [--duration-ms 15000] [--binary path]");
}

const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const surrealPort = reservation.port;
reservation.stop(true);
const surrealUser = "bench";
const surrealPass = crypto.randomUUID();
const fork = Bun.spawn([
  binary, "start", "--no-banner", "--log", "none", "--allow-all",
  "--bind", `127.0.0.1:${surrealPort}`, "--user", surrealUser, "--pass", surrealPass, "memory",
], { stdout: "ignore", stderr: "ignore" });

const results: ScenarioResult[] = [];
try {
  await waitReady(surrealPort);
  const namespace = "startup_memory_bench";
  const db = new Surreal();
  await db.connect(`ws://127.0.0.1:${surrealPort}/rpc`, {
    authentication: { username: surrealUser, password: surrealPass },
    reconnect: false,
  });
  const maxWorkspaces = Math.max(...sizes);
  const seedStarted = performance.now();
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS _system;`).collect();
  await db.use({ namespace, database: "_system" });
  const systemVersion = await applySystemSchema(db);
  const platformContentVersion = await applyPlatformContentSchema(db, namespace);
  const contentCorpus = await seedLegacyContentCorpus(db, namespace, contentMegabytes);
  await seedSyntheticWorkspaces(db, maxWorkspaces, namespace);
  const seedMs = Math.round(performance.now() - seedStarted);

  for (const size of sizes) {
    await activateWorkspaceRange(db, maxWorkspaces, size);
    results.push(await runScenario({
      workspaces: size,
      namespace,
      surrealUrl: `ws://127.0.0.1:${surrealPort}/rpc`,
      surrealUser,
      surrealPass,
      durationMs,
      outputDir,
    }));
  }
  await db.close();

  const summary = {
    generatedAt: new Date().toISOString(),
    binary,
    systemVersion,
    platformContentVersion,
    contentCorpus,
    seedMs,
    durationMs,
    results: results.map((result) => ({
      workspaces: result.workspaces,
      startupMs: result.startupMs,
      peakRssMiB: mib(result.peakRssBytes),
      peakHeapUsedMiB: mib(result.peakHeapUsedBytes),
      steadyRssMiB: mib(result.steadyRssBytes),
      peakToSteadyRatio: result.steadyRssBytes > 0 ? Math.round((result.peakRssBytes / result.steadyRssBytes) * 100) / 100 : 0,
      finalRssMiB: mib(result.finalRssBytes),
      logPath: result.logPath,
      phaseDeltas: summarizePhaseDeltas(result.samples),
    })),
  };
  await mkdir(outputDir, { recursive: true });
  await writeFile(join(outputDir, "summary.json"), JSON.stringify({
    ...summary,
    rawResults: results,
  }, null, 2), "utf8");
  console.log(JSON.stringify({ outputDir, seedMs, ...summary }, null, 2));
} finally {
  if (fork.exitCode === null && !fork.signalCode) fork.kill("SIGKILL");
  await fork.exited;
}
