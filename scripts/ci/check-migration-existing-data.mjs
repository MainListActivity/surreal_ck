// 真库旧数据迁移兼容性检查（配合公司 SurrealDB fork）
//
// 静态检查无法完全判断的场景（例如 MIGRATE EXISTING ROWS 表达式在真实旧行上报错、
// UPDATE 回填触发 EVENT/ASSERT 失败、或 compatibility level 4 下的复杂类型校验），
// 用公司 SurrealDB fork 启动本地临时内存库，先执行历史迁移并写入代表性旧数据，
// 再执行本次 PR 新增的迁移文件，确认迁移在有旧数据的库上不会失败。
//
// 用法：
//   SURREAL_BINARY=/path/to/surreal node scripts/ci/check-migration-existing-data.mjs [base-ref]
//   SURREAL_BINARY=/path/to/surreal node scripts/ci/check-migration-existing-data.mjs --files <file...>

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSchemaStateFromSources,
  normalizeType,
  parseStatement,
  splitSurrealStatements,
  typeAcceptsNone,
} from "./check-migration-compat.mjs";

const SUPPORTED_DIRS = new Set([
  "shared/sql/workspace-template",
  "shared/sql/system",
  "shared/sql/platform-content",
]);

function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("port unavailable"));
      server.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/health");
      if (res.ok) return true;
    } catch {
      // starting up
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function runSurrealSql(port, password, ns, db, sql) {
  const auth = Buffer.from("root:" + password).toString("base64");
  const headers = {
    Accept: "application/json",
    Authorization: "Basic " + auth,
    "Content-Type": "text/plain",
  };
  if (ns) headers["surreal-ns"] = ns;
  if (db) headers["surreal-db"] = db;

  const res = await fetch("http://127.0.0.1:" + port + "/sql", {
    method: "POST",
    headers,
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) {
    return { results: [], errors: [{ status: "ERR", result: "HTTP " + res.status + ": " + text.slice(0, 400) }] };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON from SurrealDB: " + text.slice(0, 400));
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Unexpected SurrealDB response: " + text.slice(0, 400));
  }
  const errors = parsed.filter((item) => item && item.status && item.status !== "OK");
  return { results: parsed, errors };
}

function synthesizeFieldValue(fieldDef) {
  const type = normalizeType(fieldDef.type ?? "any");
  if (fieldDef.assertExpr) {
    const insideMatch = /\$value\s+(?:INSIDE|IN)\s+\[([^\]]+)\]/i.exec(fieldDef.assertExpr);
    if (insideMatch) {
      const firstLiteral = insideMatch[1].split(",")[0]?.trim();
      if (firstLiteral) return firstLiteral;
    }
  }
  if (type === "string" || type.startsWith("string ")) return '"seed_legacy"';
  if (type === "int" || type === "number" || type === "float" || type === "decimal") return "1";
  if (type === "bool") return "true";
  if (type === "datetime") return "time::now()";
  if (type === "duration") return "1s";
  if (type === "uuid") return "rand::uuid()";
  if (type === "array" || type.startsWith("array<")) return "[]";
  if (type === "object") return "{}";
  const recMatch = /^record<([^|>]+)/.exec(type);
  if (recMatch) return recMatch[1].trim() + ":seed_legacy_1";
  if (type === "record") return "seed_ref:1";
  if (type.startsWith('"') || type.startsWith("'")) {
    return type.split("|")[0].trim();
  }
  return '"seed_legacy"';
}

export function buildSeedStatement(tableName, tableDef) {
  const entries = [];
  for (const [fieldName, fieldDef] of tableDef.fields.entries()) {
    if (fieldName.includes(".")) continue;
    if (fieldDef.hasDefault || fieldDef.hasValue) continue;
    if (!fieldDef.type || typeAcceptsNone(fieldDef.type)) continue;
    entries.push(fieldName + ": " + synthesizeFieldValue(fieldDef));
  }
  return "CREATE " + tableName + ":seed_legacy_1 CONTENT { " + entries.join(", ") + " };";
}

function extractTouchedExistingTables(sql, priorState) {
  const touched = new Set();
  for (const stmt of splitSurrealStatements(sql)) {
    const parsed = parseStatement(stmt);
    if (parsed && (parsed.kind === "DEFINE_FIELD" || parsed.kind === "ALTER_FIELD" || parsed.kind === "ALTER_TABLE" || parsed.kind === "DEFINE_TABLE")) {
      if (priorState.tables.has(parsed.table)) touched.add(parsed.table);
    }
    const updMatch = /^UPDATE\s+(?:ONLY\s+)?(\w+)/i.exec(stmt.trim());
    if (updMatch && priorState.tables.has(updMatch[1])) {
      touched.add(updMatch[1]);
    }
  }
  return [...touched];
}

function substitutePlaceholders(sql) {
  return sql.replaceAll("<__OIDC_JWKS_URL__>", "http://127.0.0.1:65535/jwks");
}

function getAddedSqlFilesFromGit(baseRef) {
  let mergeBase;
  try {
    mergeBase = execFileSync("git", ["merge-base", baseRef, "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return { skipped: true, reason: "无法解析 base " + baseRef + "，跳过（非 PR 环境）", files: [] };
  }
  const diff = execFileSync(
    "git",
    ["diff", "--diff-filter=A", "--name-only", mergeBase, "HEAD", "--", "shared/sql/"],
    { encoding: "utf8" },
  ).trim();
  const files = diff
    ? diff
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.endsWith(".surql") && existsSync(s))
    : [];
  return { skipped: false, files };
}

export async function runSeededMigrationCheck(targetFiles, { repoRoot = process.cwd(), binary = process.env.SURREAL_BINARY || "surreal" } = {}) {
  const byDir = new Map();
  for (const rawFile of targetFiles) {
    const rel = (path.isAbsolute(rawFile) ? path.relative(repoRoot, rawFile) : rawFile).split(path.sep).join("/");
    const dir = path.posix.dirname(rel);
    if (!SUPPORTED_DIRS.has(dir)) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(rel);
  }

  if (byDir.size === 0) {
    return { checkedFiles: 0, seededTables: [], failures: [] };
  }

  const port = await getUnusedPort();
  const password = crypto.randomBytes(16).toString("hex");
  const proc = spawn(
    binary,
    ["start", "--no-banner", "--log", "none", "--allow-all", "--bind", "127.0.0.1:" + port, "--user", "root", "--pass", password, "memory"],
    { stdio: "ignore" },
  );

  const failures = [];
  const seededTables = [];
  let checkedFiles = 0;

  try {
    const healthy = await waitForHealth(port);
    if (!healthy) {
      throw new Error("SurrealDB fork (" + binary + ") failed to start on port " + port);
    }

    for (const [dir, targets] of byDir.entries()) {
      targets.sort();
      const absDir = path.join(repoRoot, dir);
      const allInDir = readdirSync(absDir)
        .filter((name) => name.endsWith(".surql"))
        .sort()
        .map((name) => path.posix.join(dir, name));

      const firstTarget = targets[0];
      const priorFiles = allInDir.filter((f) => f < firstTarget && !targets.includes(f));
      const priorSources = priorFiles.map((f) => readFileSync(path.join(repoRoot, f), "utf8"));
      const priorState = buildSchemaStateFromSources(priorSources);

      const dbName = "compat_" + path.posix.basename(dir).replace(/[^a-z0-9]/gi, "_");
      const initRes = await runSurrealSql(
        port,
        password,
        null,
        null,
        "DEFINE NAMESPACE IF NOT EXISTS compat_check; USE NS compat_check; DEFINE DATABASE IF NOT EXISTS " + dbName + ";",
      );
      if (initRes.errors.length > 0) {
        throw new Error("Failed to init DB " + dbName + ": " + JSON.stringify(initRes.errors[0]));
      }

      // Apply all prior migrations
      for (let i = 0; i < priorFiles.length; i += 1) {
        const sql = substitutePlaceholders(priorSources[i]);
        const res = await runSurrealSql(port, password, "compat_check", dbName, sql);
        if (res.errors.length > 0) {
          console.warn(
            "[migration-existing-data] WARN prior migration " +
              priorFiles[i] +
              " returned error: " +
              JSON.stringify(res.errors[0].result ?? res.errors[0]),
          );
        }
      }

      // Seed representative existing rows for tables touched by target migrations
      const targetContents = targets.map((f) => ({
        file: f,
        sql: substitutePlaceholders(readFileSync(path.join(repoRoot, f), "utf8")),
      }));
      const touchedTables = new Set();
      for (const item of targetContents) {
        for (const t of extractTouchedExistingTables(item.sql, priorState)) {
          touchedTables.add(t);
        }
      }

      for (const tableName of touchedTables) {
        const tableDef = priorState.tables.get(tableName);
        if (!tableDef) continue;
        const seedSql = buildSeedStatement(tableName, tableDef);
        const seedRes = await runSurrealSql(port, password, "compat_check", dbName, seedSql);
        if (seedRes.errors.length === 0) {
          seededTables.push(dir + ":" + tableName);
        } else {
          console.warn(
            "[migration-existing-data] WARN could not auto-seed " +
              tableName +
              " (" +
              String(seedRes.errors[0].result ?? seedRes.errors[0]).slice(0, 180) +
              ")",
          );
        }
      }

      // Execute each new migration against the seeded database
      for (const item of targetContents) {
        checkedFiles += 1;
        const migRes = await runSurrealSql(port, password, "compat_check", dbName, item.sql);
        if (migRes.errors.length > 0) {
          for (const err of migRes.errors) {
            failures.push({
              file: item.file,
              error: String(err.result ?? JSON.stringify(err)),
            });
          }
        }
      }
    }

    return { checkedFiles, seededTables, failures };
  } finally {
    proc.kill("SIGTERM");
  }
}

async function main() {
  const args = process.argv.slice(2);
  let mode = "git";
  let baseRef = "origin/main";
  const explicitFiles = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--base" && args[i + 1]) {
      mode = "git";
      baseRef = args[++i];
    } else if (a === "--files") {
      mode = "files";
      while (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        explicitFiles.push(args[++i]);
      }
    } else if (!a.startsWith("--") && mode === "git") {
      baseRef = a;
    }
  }

  let targetFiles = [];
  if (mode === "files") {
    targetFiles = explicitFiles;
  } else {
    const gitRes = getAddedSqlFilesFromGit(baseRef);
    if (gitRes.skipped) {
      console.log("[migration-existing-data] " + gitRes.reason);
      process.exit(0);
    }
    targetFiles = gitRes.files;
  }

  if (targetFiles.length === 0) {
    console.log("[migration-existing-data] 无新增迁移文件，跳过真库旧数据检查。");
    process.exit(0);
  }

  const res = await runSeededMigrationCheck(targetFiles, { repoRoot: process.cwd() });
  if (res.checkedFiles === 0) {
    console.log("[migration-existing-data] 新增文件不在可回放迁移目录内，跳过。");
    process.exit(0);
  }

  if (res.failures.length > 0) {
    for (const f of res.failures) {
      console.error("[migration-existing-data] FAIL " + f.file + ": " + f.error);
    }
    console.error(
      "\n[migration-existing-data] 新迁移在带旧数据的公司 SurrealDB fork 上执行失败，生产升级会中断；请先改为 option<...> 或补齐 MIGRATE EXISTING ROWS 回填旧行。",
    );
    process.exit(1);
  }

  console.log(
    "[migration-existing-data] 通过（共验证 " +
      res.checkedFiles +
      " 个新迁移，预置旧数据表 " +
      res.seededTables.length +
      " 张：" +
      (res.seededTables.join(", ") || "无") +
      "）。",
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("[migration-existing-data] ERROR:", err);
    process.exit(1);
  });
}
