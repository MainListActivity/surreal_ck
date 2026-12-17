import { escapeIdent } from "surrealdb";
import { z } from "zod";
import { WORKSPACE_TEMPLATE_VERSION, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { materializeWorkspaceMigrationSql, type WorkspaceMigrationExecutionClient } from "../db/workspace-migration-execution";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";

// 只分离已审核过的顶层语句。迁移文件按约定顶层关键字顶格，嵌套语句缩进。
// 遇到新增入口定义先拒绝预建，普通逐步开通仍可用。
const deferred = new Set([1, 7, 61, 70, 74, 76, 77, 78, 80, 83, 84, 88, 89, 91, 92, 96]);

export function splitReserveTemplate(scripts: readonly WorkspaceTemplateScript[]) {
  const access = new Map<string, string>();
  const base = scripts.map(script => {
    const parts = script.sql.split(/(?=^(?:DEFINE|ALTER|REMOVE|INSERT|UPSERT|DELETE|UPDATE|CREATE|RETURN)\s)/mu);
    const sql = parts.filter(part => {
      if (!/^DEFINE (?:ACCESS|API) /u.test(part)) return true;
      if (!deferred.has(script.version)) throw new Error("unreviewed reserve access migration");
      // 只合并已经审核的同名 OVERWRITE，保持第一次定义的顺序。
      // IF NOT EXISTS 和非覆盖语句不参与合并。
      const key = /^DEFINE (?:ACCESS OVERWRITE \w+|API OVERWRITE '[^']+')/u.exec(part)?.[0];
      access.set(key ?? String(access.size), part);
      return false;
    }).join("");
    if (/\b(?:DEFINE|ALTER|REMOVE)\s+(?:ACCESS|API|USER)\b/iu.test(sql)) throw new Error("unexpected reserve access statement");
    return { ...script, sql };
  });
  return { base, access: [...access.values()].join("\n") };
}

const catalogSchema = z.tuple([z.object({
  tables: z.record(z.string(), z.string()), accesses: z.record(z.string(), z.unknown()),
  users: z.record(z.string(), z.unknown()), apis: z.record(z.string(), z.unknown()),
}), z.array(z.unknown())]);
const indexSchema = z.array(z.object({ indexes: z.record(z.string(), z.string()) }));
const reportSchema = z.array(z.object({ building: z.object({ status: z.string() }) }));

export async function verifyReserve(db: WorkspaceMigrationExecutionClient) {
  const [catalog, owners] = catalogSchema.parse(await db.query("INFO FOR DB; SELECT VALUE id FROM user LIMIT 1;"));
  if (owners.length || [catalog.accesses, catalog.users, catalog.apis].some(v => Object.keys(v).length)) {
    throw new Error("reserve database is not isolated");
  }
  return verifyTemplateIndexes(db, catalog.tables);
}

export async function verifyTemplateIndexes(db: WorkspaceMigrationExecutionClient, known?: Record<string, string>) {
  const catalog = known ?? z.tuple([z.object({ tables: z.record(z.string(), z.string()) })]).parse(await db.query("INFO FOR DB;"))[0].tables;
  const tables = Object.keys(catalog).map(name => escapeIdent(name));
  const definitions = indexSchema.parse(await db.query(tables.map(t => `INFO FOR TABLE ${t};`).join("\n")));
  if (!tables.length || definitions.length !== tables.length) throw new Error("incomplete reserve catalog");
  const probes = definitions.flatMap(({ indexes }, i) =>
    Object.keys(indexes).map(index => `INFO FOR INDEX ${escapeIdent(index)} ON TABLE ${tables[i]};`));
  if (!probes.length) throw new Error("empty reserve index catalog");
  await waitForIndexes(db, probes);
  return { tables: tables.length, indexes: probes.length };
}

// 新库定义索引不在写事务里等，提交后等到 ready 再开下一笔，避免并发构建互相越过写围栏。
const DEFINE_INDEX_STATEMENT_RE = /(^DEFINE\s+INDEX\b[\s\S]*?)(;)/gim;
export function withConcurrentIndexBuilds(sql: string): string {
  return sql.replace(DEFINE_INDEX_STATEMENT_RE, (match, head: string, semi: string) =>
    /CONCURRENTLY\s*$/i.test(head.trimEnd()) ? match : `${head} CONCURRENTLY${semi}`);
}

export async function waitForDefinedIndexes(db: WorkspaceMigrationExecutionClient, sql: string) {
  const probes = new Set<string>();
  for (const [statement] of sql.matchAll(DEFINE_INDEX_STATEMENT_RE)) {
    const match = /^DEFINE\s+INDEX\s+(?:IF NOT EXISTS |OVERWRITE )?(\w+)\s+ON\s+(?:TABLE\s+)?(\w+)\b/iu.exec(statement);
    if (!match) throw new Error("unrecognized template index");
    probes.add(`INFO FOR INDEX ${escapeIdent(match[1]!)} ON TABLE ${escapeIdent(match[2]!)};`);
  }
  if (probes.size) await waitForIndexes(db, [...probes]);
}

async function waitForIndexes(db: WorkspaceMigrationExecutionClient, probes: string[]) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const reports = reportSchema.parse(await db.query(probes.join("\n")));
    if (reports.length !== probes.length || reports.some(r => ["error", "aborted"].includes(r.building.status))) {
      throw new Error("invalid reserve index state");
    }
    if (reports.every(r => r.building.status === "ready")) return;
    await Bun.sleep(Math.min(500, 20 * 2 ** attempt));
  }
  throw new Error("reserve index readiness timeout");
}

export async function installReserveTemplate(
  db: WorkspaceMigrationExecutionClient, scripts: readonly WorkspaceTemplateScript[],
  write: (body: string, version: number) => Promise<void>,
  yieldToForeground: () => Promise<void>,
) {
  const { base } = splitReserveTemplate(scripts);
  if (base.length !== WORKSPACE_TEMPLATE_VERSION || base.some((s, i) => s.version !== i + 1)) {
    throw new Error("reserve template version gap");
  }
  // 逐次提交并更新建库租约，不与在线开通争用模板槽位。
  for (const script of base) {
    await yieldToForeground();
    const sql = await materializeWorkspaceMigrationSql(db, script);
    const body = withConcurrentIndexBuilds(sql).replace(/^\s*BEGIN TRANSACTION;|COMMIT TRANSACTION;\s*$/giu, "");
    await retryAtomicConflict(() => write(body, script.version), undefined, 6, 60_000);
    await waitForDefinedIndexes(db, body);
  }
  await yieldToForeground();
  return verifyReserve(db);
}
