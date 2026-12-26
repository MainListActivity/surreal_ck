import { env } from "../env";
import { installSurrealWriteFence } from "./maintenance-fence";

installSurrealWriteFence();
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import {
  buildRepairSql,
  buildTemplateCatalog,
  canHoldInsteadOfFailing,
  deriveDeleteCountSql,
  extractPreflightRepairs,
  formatDriftLines,
  scanDatabase,
  scanTemplateDrift,
  type DriftScanResult,
  type TemplateDrift,
} from "./schema-drift";
import { upgradeHoldSupported } from "../workspaces/upgrade-hold";
import { closeSurrealBounded, createServerSurreal } from "./surreal-close";

/**
 * 发布前 schema 漂移预检（只读扫描 + 可选安全类幂等修复）。
 *
 * 背景：迁移 093 因 ws_d286c8bca83d 的 workbook_template 老行缺 quick_tasks
 * （016 之前写入）在 UPDATE 全行类型强制下失败，连续三次发布在桥接阶段 600s 超时。
 * 本预检在迁移执行前扫描全部 SCHEMAFULL 表，把「迁移中途中止」前移为「迁移前明确失败」。
 *
 * 分类处置（依据见 schema-drift.ts 头注）：
 * - 缺带字面量 DEFAULT 的必填字段：--repair-safe 时用 schema 自己的 DEFAULT 幂等回填
 *   （?? 合流，健康行 no-op），不失败；
 * - 工作区缺少模板该有的表、或表结构模式与模板不符，且待执行的迁移不会先纠正：失败，人工处理；
 *   以上人工类问题只出现在一个工作区时放行，由迁移阶段决定是否让它转为只读；系统库、内容库或两个以上工作区仍失败；
 *   只缺字段、索引或事件：列出但不失败（管理员可以自行改表，不能因此挡住所有发布）；
 * - 缺无 DEFAULT 必填 / 类型不符 / 多余字段：列出库/表/行数/字段后失败（exit 1），人工处理。
 *
 * 用法：bun run --env-file=<server.env> src/db/schema-drift-cli.ts [--repair-safe]
 * 退出码：0=无人工类漂移（含已自动修复）；1=存在人工类漂移或扫描错误；2=连接/枚举异常。
 */
function fail(message: string): never {
  console.error(`drift-preflight: ${message}`);
  process.exit(2);
}

const repairSafe = process.argv.includes("--repair-safe");
const timeout = setTimeout(() => fail("timed out after 25 minutes"), 25 * 60 * 1000);

const db = createServerSurreal();
try {
  await db.connect(env.SURREAL_URL, {
    authentication: {
      username: env.SURREAL_ROOT_USER,
      password: env.SURREAL_ROOT_PASS,
    },
  });
  await db.use({ namespace: env.SURREAL_NS, database: "_system" });

  const workspaceRows = await db.query(
    "SELECT id, db_name, status, hosted_purge_started_at, test_origin FROM workspace;",
  );
  const rows = Array.isArray(workspaceRows) && Array.isArray(workspaceRows[0]) ? workspaceRows[0] : [];
  const databases: string[] = ["_system", env.CONTENT_DATABASE];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const dbName = Reflect.get(row, "db_name");
    const status = Reflect.get(row, "status");
    if (typeof dbName !== "string") continue;
    if (status === "provisioning" || status === "provisioning_error") continue;
    if (Reflect.get(row, "hosted_purge_started_at") != null) continue;
    if (Reflect.get(row, "test_origin") === "test-teardown") continue;
    databases.push(dbName);
  }

  const result: DriftScanResult = { databases: 0, tables: 0, drifted: [], errors: [] };
  console.info(`drift-preflight: scanning ${databases.length} databases`);
  // 4 路并发扫库：单连接多路复用（SDK 单连接即可并发 query），全量扫描不阻塞发布过久。
  // 注意 use() 切换是连接级状态，scanDatabase 内每次 use 后紧跟的查询在同一数据库上下文
  // 串行执行——因此并发必须按库分连接。改为每并发 worker 独立连接。
  const templateCatalog = buildTemplateCatalog(await loadTemplateScripts());
  const templateDrift: TemplateDrift[] = [];
  const concurrency = 4;
  const queue = [...databases];
  async function worker() {
    const scoped = createServerSurreal();
    try {
      await scoped.connect(env.SURREAL_URL, {
        authentication: {
          username: env.SURREAL_ROOT_USER,
          password: env.SURREAL_ROOT_PASS,
        },
      });
      await scoped.use({ namespace: env.SURREAL_NS, database: "_system" });
      for (;;) {
        const database = queue.shift();
        if (database === undefined) return;
        try {
          const scan = await scanDatabase(scoped, env.SURREAL_NS, database);
          result.databases += 1;
          result.tables += scan.tables;
          result.drifted.push(...scan.drifted);
          result.errors.push(...scan.errors);
          if (database.startsWith("ws_")) {
            templateDrift.push(await scanTemplateDrift(scoped, env.SURREAL_NS, database, templateCatalog));
          }
        } catch (cause) {
          result.errors.push({
            database,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
    } finally {
      await closeSurrealBounded(scoped);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, databases.length) }, () => worker()));

  // 扫描摘要先行输出——这是修复前计数证据（人工类行数/样本随漂移行一并落发布日志）。
  for (const line of formatDriftLines(result)) {
    console.info(`drift: ${line}`);
  }

  // 迁移内预检修复块：人工类漂移存在时，对工作区库执行版本化迁移中标记的幂等修复
  // （解决「修复在迁移里、预检先于迁移」死锁），逐库输出删除行数后复扫。仅 DELETE 收窄
  // 形态可推导计数；其余形态跳过计数但不阻断执行。
  const preScanHuman = result.drifted.filter((d) => d.humanRequired.length > 0);
  if (preScanHuman.length > 0) {
    const migrationsDir = fileURLToPath(new URL("../../../shared/sql/workspace-template", import.meta.url));
    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".surql")).sort();
    const blocks: Array<{ migration: string; sql: string }> = [];
    for (const file of files) {
      for (const block of extractPreflightRepairs(await readFile(`${migrationsDir}/${file}`, "utf8"))) {
        blocks.push({ migration: file, sql: block });
      }
    }
    if (blocks.length > 0) {
      const workspaceDbs = databases.filter((d) => d.startsWith("ws_"));
      for (const database of workspaceDbs) {
        await db.use({ namespace: env.SURREAL_NS, database });
        for (const block of blocks) {
          const countQuery = deriveDeleteCountSql(block.sql);
          let deleted = "?";
          if (countQuery) {
            try {
              const countResult = await db.query(countQuery.countSql);
              const rows = Array.isArray(countResult) && Array.isArray(countResult[0]) ? countResult[0] : [];
              const n = typeof rows[0] === "object" && rows[0] !== null ? Reflect.get(rows[0], "count") : 0;
              deleted = String(typeof n === "number" ? n : 0);
            } catch { deleted = "?"; }
          }
          if (deleted !== "0") {
            await db.query(block.sql);
            console.info(`drift-preflight: pre-repair ${database} migration=${block.migration} deleted=${deleted}`);
          }
        }
      }
      // 复扫仅人工类漂移库：修复块幂等，未漂移库不会有变化。
      const driftedDbs = [...new Set(preScanHuman.map((d) => d.database))];
      for (const database of driftedDbs) {
        const rescan = await scanDatabase(db, env.SURREAL_NS, database);
        result.drifted = result.drifted.filter((d) => d.database !== database);
        result.drifted.push(...rescan.drifted);
        result.errors = result.errors.filter((e) => e.database !== database);
        result.errors.push(...rescan.errors);
      }
      console.info(`drift-preflight: re-scanned ${driftedDbs.length} databases after migration repairs`);
    }
  }

  const humanDrift = result.drifted.filter((d) => d.humanRequired.length > 0);
  const repairable = result.drifted.filter((d) =>
    d.humanRequired.length === 0 && Object.keys(d.repairableDefaults).length > 0);

  console.info(
    `drift-preflight: scanned databases=${result.databases} tables=${result.tables}`
    + ` drifted=${result.drifted.length} auto-repairable=${repairable.length} human=${humanDrift.length}`
    + ` errors=${result.errors.length}`,
  );

  if (repairSafe && repairable.length > 0) {
    for (const drift of repairable) {
      const sql = buildRepairSql(drift.table, drift.repairableDefaults);
      if (!sql) continue;
      try {
        await db.use({ namespace: env.SURREAL_NS, database: drift.database });
        await db.query(sql);
        const counts = Object.keys(drift.repairableDefaults)
          .map((f) => `${f}×${drift.missingRequired[f] ?? "?"}`).join(",");
        console.info(`drift-preflight: auto-repaired ${drift.database}/${drift.table} rows=${drift.rows} fields=${counts}`);
      } catch (cause) {
        // 修复 UPDATE 触发全行强制时，同行若存在人工类漂移（类型不符等）会失败——如实升级人工。
        console.error(
          `drift-preflight: auto-repair FAILED ${drift.database}/${drift.table}:`
          + ` ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        humanDrift.push({
          ...drift,
          humanRequired: [{
            field: Object.keys(drift.repairableDefaults).join(","),
            class: "type-mismatch",
            reason: "自动回填 UPDATE 被全行强制拒绝，同行可能存在类型不符等人工类漂移",
          }],
        });
      }
    }
  } else if (!repairSafe && repairable.length > 0) {
    console.info(`drift-preflight: report-only, ${repairable.length} tables have auto-repairable drift`);
  }

  for (const drift of templateDrift) {
    if (drift.blocking.length > 0) console.error(`drift: TEMPLATE ${drift.database} ${drift.blocking.join(" ")}`);
    if (drift.advisory.length > 0) console.info(`drift: template-advisory ${drift.database} ${drift.advisory.join(" ")}`);
  }
  const blocked = templateDrift.filter((drift) => drift.blocking.length > 0);
  console.info(
    `drift-preflight: template workspaces=${templateDrift.length} blocking=${blocked.length}`
    + ` advisory=${templateDrift.filter((drift) => drift.advisory.length > 0).length}`,
  );

  // 单个工作区的问题不挡发布：迁移若真的失败，只有它转为只读。两个以上多半是脚本或平台问题。
  const affected = new Set([...blocked, ...humanDrift].map((drift) => drift.database));
  if (result.errors.length === 0 && upgradeHoldSupported() && canHoldInsteadOfFailing(affected)) {
    console.warn(`drift-preflight: tolerated workspace=${[...affected].join()} reason=single-workspace`);
    process.exit(0);
  }
  if (result.errors.length > 0) {
    console.error(`drift-preflight: scan errors present, failing closed`);
    process.exit(1);
  }
  if (blocked.length > 0) {
    console.error(`drift-preflight: system tables differ from template in ${blocked.length} workspaces, failing before migrations`);
    process.exit(1);
  }
  if (humanDrift.length > 0) {
    const summary = humanDrift.map((d) => `${d.database}/${d.table}`).join(" ");
    console.error(`drift-preflight: HUMAN-required drift in ${humanDrift.length} tables: ${summary}`);
    process.exit(1);
  }
  process.exit(0);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  clearTimeout(timeout);
  await closeSurrealBounded(db);
}
