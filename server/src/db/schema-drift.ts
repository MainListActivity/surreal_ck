// 只读 schema 漂移检查：对比各数据库中既有行与当前 SCHEMAFULL 定义，
// 找出「缺必填字段 / 类型不符 / 多余字段」的行。生产事故背景：016 之前写入的
// workbook_template 行缺 quick_tasks，SurrealDB 对 UPDATE 做全行类型强制，
// 导致迁移 UPDATE 失败、发布中止。本模块只读；修复规划与执行分离（见 planSafeRepairs）。
//
// 分类策略（发布预检的处置依据）：
// - missing-required 且字段带字面量 DEFAULT（[]/{} /false/true/整数/简单字符串）：
//   可安全幂等回填——回填值就是 schema 自己给新行赋的值，无语义选择，幂等。
// - missing-required 但无 DEFAULT（或 DEFAULT 是表达式）、type-mismatch、extra-field：
//   必须人工处理——分别涉及「无法虚构语义」「数据语义不清」「需要删除数据」。

import { buildLegacyQuotaCleanupSurql } from "@surreal-ck/shared";
import { LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION } from "@surreal-ck/shared/workspace-migration-manifest";
import { UPGRADE_HOLD_LIMIT } from "../workspaces/upgrade-hold";

export interface DriftQueryClient {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  use(scope: { namespace: string; database: string }): Promise<unknown>;
}

export type DriftClass = "missing-required" | "type-mismatch" | "extra-field";

export interface FieldInfo {
  name: string;
  kind: string;
  defaultExpr?: string;
  defaultAlways?: boolean;
  hasValue: boolean;
  table: string;
}

export interface TableDrift {
  database: string;
  table: string;
  /** 缺必填/类型不符违例行数（extra-field 行数单列）。 */
  rows: number;
  sampleIds: string[];
  /** 缺该必填字段（NONE）的行数；仅非 option 且无 VALUE 子句字段。 */
  missingRequired: Record<string, number>;
  /** 类型不符的行数（值存在但 type::of 不匹配）。 */
  typeMismatch: Record<string, number>;
  /** 带 schema 外多余字段的行数。 */
  extraFieldRows: number;
  /** 多余字段名样本。 */
  extraFieldNames: string[];
  /** 可安全幂等回填的字段及其 DEFAULT 字面量。 */
  repairableDefaults: Record<string, string>;
  /** 必须人工处理的字段及原因。 */
  humanRequired: Array<{ field: string; class: DriftClass; reason: string }>;
}

export interface DriftScanResult {
  databases: number;
  tables: number;
  drifted: TableDrift[];
  /** 扫描中出错（库不存在、权限等）的库/表，按人工类处理。 */
  errors: Array<{ database: string; table?: string; message: string }>;
}

function rows0(result: unknown): unknown[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? (result[0] as unknown[]) : [];
}

function firstCount(result: unknown): number {
  const rows = rows0(result);
  const row = rows[0] as { count?: unknown } | undefined;
  return typeof row?.count === "number" ? row.count : 0;
}

/** INFO FOR TABLE STRUCTURE 的 fields 数组 → FieldInfo（仅顶层字段；嵌套 `x.*` v1 不覆盖）。 */
export function parseTableFields(table: string, infoResult: unknown): FieldInfo[] {
  const info = Array.isArray(infoResult) ? infoResult[0] : undefined;
  const fields = typeof info === "object" && info !== null ? Reflect.get(info, "fields") : undefined;
  if (!Array.isArray(fields)) return [];
  const out: FieldInfo[] = [];
  for (const f of fields) {
    if (typeof f !== "object" || f === null) continue;
    const rawName = Reflect.get(f, "name");
    const kind = Reflect.get(f, "kind");
    if (typeof rawName !== "string" || typeof kind !== "string") continue;
    // 保留字字段名在 INFO 输出中带反引号（实测：`sequence`/`before`/`after` 返回为
    // "`sequence`" 等），而物理行键不带——不归一化会把 schema 字段误判为缺失+多余双重漂移。
    const name = rawName.length > 2 && rawName.startsWith("`") && rawName.endsWith("`")
      ? rawName.slice(1, -1)
      : rawName;
    if (name.includes(".")) continue; // 嵌套字段（x.* 与 x.y 点路径）v1 不覆盖：实测父对象缺失时嵌套键不触发全行强制失败
    const defaultExpr = Reflect.get(f, "default");
    out.push({
      name,
      kind,
      table,
      defaultExpr: typeof defaultExpr === "string" ? defaultExpr : undefined,
      defaultAlways: Reflect.get(f, "default_always") === true,
      hasValue: typeof Reflect.get(f, "value") === "string",
    });
  }
  return out;
}

export function isOptionalKind(kind: string): boolean {
  return kind.startsWith("none |") || kind === "any";
}

/** kind（INFO 结构化形式）→ type::of 可接受的类型名集合；未知类型返回 null（跳过类型检查，不误报）。 */
export function acceptedTypeNames(kind: string): string[] | null {
  const base = kind.startsWith("none | ") ? kind.slice("none | ".length).trim() : kind.trim();
  if (base === "any") return null;
  if (base === "string") return ["string"];
  if (base === "int") return ["int"];
  if (base === "float") return ["float", "int"];
  if (base === "number" || base === "decimal") return ["int", "float", "decimal"];
  if (base === "bool") return ["bool"];
  if (base === "datetime") return ["datetime"];
  if (base === "object") return ["object"];
  if (base.startsWith("array")) return ["array"];
  if (base.startsWith("record")) return ["record"];
  // duration/geometry/union 等复杂类型 v1 不做类型检查（不缺判 NONE，那只与类型无关）。
  return null;
}

const SIMPLE_LITERAL_DEFAULT = /^(\[\]|\{\}|false|true|-?\d+|"[^"\\]*")$/;

/** 可安全幂等回填的 DEFAULT：必须是字面量，不能是 time::now() 等表达式。 */
export function repairableDefault(field: FieldInfo): string | undefined {
  if (field.defaultExpr === undefined) return undefined;
  if (!SIMPLE_LITERAL_DEFAULT.test(field.defaultExpr.trim())) return undefined;
  return field.defaultExpr.trim();
}

function fieldIdent(name: string): string {
  // 字段名来自本库 schema（非用户输入），仍按反引号转义兜底。
  return `\`${name.replace(/`/g, "\\`")}\``;
}

/** 构造单表违例计数/采样查询。仅 SCHEMAFULL 表调用。 */
export function buildViolationQueries(table: string, fields: FieldInfo[]): {
  countSql: string;
  sampleSql: string;
  missingChecks: Array<{ field: string; condition: string }>;
  mismatchChecks: Array<{ field: string; condition: string }>;
} {
  const missingChecks: Array<{ field: string; condition: string }> = [];
  const mismatchChecks: Array<{ field: string; condition: string }> = [];
  for (const f of fields) {
    if (f.hasValue) continue; // VALUE 子句字段写入时自动计算，不产生强制失败
    if (!isOptionalKind(f.kind)) {
      missingChecks.push({ field: f.name, condition: `${fieldIdent(f.name)} IS NONE` });
    }
    if (f.kind !== "any") {
      const accepted = acceptedTypeNames(f.kind);
      if (accepted) {
        const disjunction = accepted.map((t) => `type::of(${fieldIdent(f.name)}) = '${t}'`).join(" OR ");
        mismatchChecks.push({
          field: f.name,
          condition: `(${fieldIdent(f.name)} IS NOT NONE AND NOT (${disjunction}))`,
        });
      }
    }
  }
  // extra-field 不用 object::keys 的 WHERE 内求值：实测 fork 在同一查询的
  // WHERE/SELECT 上下文中对物理 NONE 键求值不一致（product_plan 误报），
  // 改为 scanTable 中 SELECT 投影 + TS 比对。
  const all = [
    ...missingChecks.map((c) => c.condition),
    ...mismatchChecks.map((c) => c.condition),
  ];
  const disjunction = all.join(" OR ");
  return {
    countSql: disjunction.length > 0
      ? `SELECT count() FROM \`${table}\` WHERE ${disjunction} GROUP ALL;`
      : "",
    sampleSql: `SELECT id FROM \`${table}\` WHERE ${disjunction} LIMIT 8;`,
    missingChecks,
    mismatchChecks,
  };
}

/** 扫描单个 SCHEMAFULL 表。无漂移返回 null。 */
export async function scanTable(
  db: DriftQueryClient,
  database: string,
  table: string,
  fields: FieldInfo[],
): Promise<TableDrift | null> {
  if (fields.length === 0) return null;
  const q = buildViolationQueries(table, fields);
  const rows = q.countSql.length > 0 ? firstCount(await db.query(q.countSql)) : 0;

  let sampleIds: string[] = [];
  const missingRequired: Record<string, number> = {};
  const typeMismatch: Record<string, number> = {};
  const repairableDefaults: Record<string, string> = {};
  const humanRequired: TableDrift["humanRequired"] = [];
  const fieldByName = new Map(fields.map((f) => [f.name, f]));

  if (rows > 0) {
    sampleIds = rows0(await db.query(q.sampleSql))
      .map((r) => (typeof r === "object" && r !== null ? Reflect.get(r, "id") : undefined))
      .filter((v): v is string => typeof v === "string")
      .slice(0, 8);

    for (const check of q.missingChecks) {
      const count = firstCount(await db.query(
        `SELECT count() FROM \`${table}\` WHERE ${check.condition} GROUP ALL;`,
      ));
      if (count === 0) continue;
      missingRequired[check.field] = count;
      const field = fieldByName.get(check.field)!;
      const literal = repairableDefault(field);
      if (literal !== undefined) {
        repairableDefaults[check.field] = literal;
      } else {
        humanRequired.push({
          field: check.field,
          class: "missing-required",
          reason: field.defaultExpr !== undefined
            ? `DEFAULT 是表达式而非字面量（${field.defaultExpr}），不自动回填`
            : "必填字段无 DEFAULT，无法虚构语义",
        });
      }
    }
    for (const check of q.mismatchChecks) {
      const count = firstCount(await db.query(
        `SELECT count() FROM \`${table}\` WHERE ${check.condition} GROUP ALL;`,
      ));
      if (count === 0) continue;
      typeMismatch[check.field] = count;
      humanRequired.push({
        field: check.field,
        class: "type-mismatch",
        reason: "值存在但类型不符，数据语义需人工裁定",
      });
    }
  }

  // extra-field：SELECT 投影的 object::keys 语义实测正确（WHERE 内求值不一致不可用），
  // 键集合在 TS 比对。keys 列小（每行数十字节），全表扫一次成本可接受。
  const known = new Set(["id", ...fields.map((f) => f.name)]);
  const extraKeysByRow = new Map<string, Set<string>>();
  const keyRows = rows0(await db.query(`SELECT id, object::keys($this) AS keys FROM \`${table}\`;`));
  for (const row of keyRows) {
    if (typeof row !== "object" || row === null) continue;
    const keys = Reflect.get(row, "keys");
    if (!Array.isArray(keys)) continue;
    for (const k of keys) {
      if (typeof k !== "string" || known.has(k)) continue;
      if (!extraKeysByRow.has(k)) extraKeysByRow.set(k, new Set());
    }
  }
  let extraFieldRows = 0;
  for (const row of keyRows) {
    if (typeof row !== "object" || row === null) continue;
    const keys = Reflect.get(row, "keys");
    if (Array.isArray(keys) && keys.some((k) => typeof k === "string" && !known.has(k))) extraFieldRows += 1;
  }
  const extraFieldNames = [...extraKeysByRow.keys()].sort().slice(0, 10);
  if (extraFieldRows > 0) {
    humanRequired.push({
      field: extraFieldNames.join(",") || "(unknown)",
      class: "extra-field",
      reason: "schema 外多余字段，删除数据需人工裁定",
    });
  }

  if (rows === 0 && extraFieldRows === 0) return null;

  return {
    database,
    table,
    rows,
    sampleIds,
    missingRequired,
    typeMismatch,
    extraFieldRows,
    extraFieldNames,
    repairableDefaults,
    humanRequired,
  };
}

export interface ScanDatabaseOptions {
  concurrency?: number;
  /** 跳过这些表（如易变的大数据量日志表）。 */
  skipTables?: (table: string) => boolean;
}

/** 扫描一个数据库的全部 SCHEMAFULL 表。 */
export async function scanDatabase(
  db: DriftQueryClient,
  namespace: string,
  database: string,
  options: ScanDatabaseOptions = {},
): Promise<{ drifted: TableDrift[]; tables: number; errors: DriftScanResult["errors"] }> {
  const errors: DriftScanResult["errors"] = [];
  await db.use({ namespace, database });
  const structure = await db.query("INFO FOR DB STRUCTURE;");
  const info = Array.isArray(structure) ? structure[0] : undefined;
  const tables = typeof info === "object" && info !== null ? Reflect.get(info, "tables") : undefined;
  if (!Array.isArray(tables)) {
    errors.push({ database, message: "INFO FOR DB STRUCTURE 无 tables" });
    return { drifted: [], tables: 0, errors };
  }
  const schemafullTables = tables
    .filter((t): t is { name: string } =>
      typeof t === "object" && t !== null
      && Reflect.get(t, "schemafull") === true
      && typeof Reflect.get(t, "name") === "string")
    .map((t) => t.name)
    .filter((name) => !(options.skipTables?.(name) ?? false));

  const drifted: TableDrift[] = [];
  for (const table of schemafullTables.sort()) {
    try {
      const fields = parseTableFields(table, await db.query(`INFO FOR TABLE \`${table}\` STRUCTURE;`));
      const drift = await scanTable(db, database, table, fields);
      if (drift) drifted.push(drift);
    } catch (cause) {
      errors.push({ database, table, message: cause instanceof Error ? cause.message : String(cause) });
    }
  }
  return { drifted, tables: schemafullTables.length, errors };
}

/** 可安全修复字段的幂等回填 SQL：单表单语句覆盖全部字段，?? 合流对健康行 no-op。 */
export function buildRepairSql(table: string, repairableDefaults: Record<string, string>): string | null {
  const entries = Object.entries(repairableDefaults);
  if (entries.length === 0) return null;
  const assignments = entries
    .map(([field, literal]) => `${fieldIdent(field)} = ${fieldIdent(field)} ?? ${literal}`)
    .join(", ");
  return `UPDATE \`${table}\` SET ${assignments};`;
}

/** 汇总为发布日志用的单行文本（每行一个库/表）。 */
export function formatDriftLines(result: DriftScanResult): string[] {
  const lines: string[] = [];
  for (const drift of result.drifted) {
    const parts: string[] = [];
    const missing = Object.entries(drift.missingRequired).map(([f, n]) => `${f}×${n}`).join(",");
    if (missing) parts.push(`missing=${missing}`);
    const mismatch = Object.entries(drift.typeMismatch).map(([f, n]) => `${f}×${n}`).join(",");
    if (mismatch) parts.push(`type=${mismatch}`);
    if (drift.extraFieldRows > 0) parts.push(`extra=${drift.extraFieldNames.join("+")}×${drift.extraFieldRows}`);
    const cls = drift.humanRequired.length > 0 ? "HUMAN" : "auto-repairable";
    lines.push(`${cls} ${drift.database}/${drift.table} rows=${drift.rows} ${parts.join(" ")} sample=${drift.sampleIds.slice(0, 3).join(",")}`);
  }
  for (const err of result.errors) {
    lines.push(`ERROR ${err.database}${err.table ? `/${err.table}` : ""} ${err.message}`);
  }
  return lines;
}

// ---- 迁移内预检修复块 ----
// 解决死锁：修复写在版本化迁移里（可审计、适用所有工作区、含全新环境），但预检先于迁移执行，
// 人工类漂移不除则发布永远过不了预检。迁移作者把幂等修复语句包在标记块内，预检在扫描后、
// 判定前对工作区库执行一次（重复执行必须 no-op），再复扫。非收窄修复不得入块。

const REPAIR_BEGIN = "-- >>preflight-repair-begin";
const REPAIR_END = "-- >>preflight-repair-end";

/** 从迁移 SQL 文本提取全部预检修复块（保留原始顺序，含注释以便审计）。 */
export function extractPreflightRepairs(sql: string): string[] {
  const blocks: string[] = [];
  let rest = sql;
  for (;;) {
    const begin = rest.indexOf(REPAIR_BEGIN);
    if (begin === -1) break;
    const end = rest.indexOf(REPAIR_END, begin);
    if (end === -1) break;
    const body = rest.slice(begin + REPAIR_BEGIN.length, end);
    const statements = body
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    if (statements.length > 0) blocks.push(statements);
    rest = rest.slice(end + REPAIR_END.length);
  }
  return blocks;
}

/** 块内含 `DELETE FROM t WHERE <cond>;` 语句时可推导删除前计数查询；其他形态返回 null（跳过计数不阻断）。 */
export function deriveDeleteCountSql(block: string): { table: string; countSql: string } | null {
  const match = /DELETE\s+FROM\s+(?:ONLY\s+)?`?([A-Za-z_][A-Za-z0-9_]*)`?\s+WHERE\s+([^;]+);/is.exec(block);
  if (!match) return null;
  const [, table, cond] = match;
  return {
    table,
    countSql: `SELECT count() FROM \`${table}\` WHERE ${cond.trim()} GROUP ALL;`,
  };
}

// ---- 表结构与模板比对 ----
// 行扫描只看已经是严格结构的表，因此「该有的表不存在」和「表是宽松结构」都查不出来。旧工作区一旦
// 有这类差异，后面的迁移就会在已升级一部分工作区之后才失败。这里逐个脚本推演模板该有的对象再比对。

type TemplateObject = { table: string; kind: "fields" | "indexes" | "events"; name: string; versions: number[] };
type TemplateTable = {
  schemafull: boolean;
  since: number;
  /** 每个提到这张表的脚本版本 → 它的第一条相关语句能否把表纠正为模板要求的结构。 */
  touched: Map<number, { whenMissing: boolean; whenLoose: boolean }>;
};
export type TemplateCatalog = { tables: Map<string, TemplateTable>; objects: Map<string, TemplateObject> };

const TEMPLATE_STATEMENT =
  /^\s*(DEFINE|ALTER|REMOVE)\s+(TABLE|FIELD|INDEX|EVENT)\s+((?:OVERWRITE|IF\s+(?:NOT\s+)?EXISTS)\s+)?(\S+?)(?:\s+ON\s+(?:TABLE\s+)?`?(\w+)`?)?(?=[\s;])([^;]*)/gim;
const OBJECT_KINDS = { FIELD: "fields", INDEX: "indexes", EVENT: "events" } as const;
const plainName = (name: string) => name.replaceAll("`", "");

export function buildTemplateCatalog(scripts: ReadonlyArray<{ version: number; sql: string }>): TemplateCatalog {
  const tables: TemplateCatalog["tables"] = new Map();
  const objects: TemplateCatalog["objects"] = new Map();
  for (const { version, sql: source } of [...scripts].sort((left, right) => left.version - right.version)) {
    // 这个版本的语句在执行时才生成，仓库里的脚本只是占位。
    const sql = version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION ? buildLegacyQuotaCleanupSurql([]) : source;
    for (const match of sql.replace(/--.*$/gm, "").matchAll(TEMPLATE_STATEMENT)) {
      const [verb, target] = [match[1]!.toUpperCase(), match[2]!.toUpperCase()];
      const [option, name, rest] = [match[3]?.trim().toUpperCase(), plainName(match[4]!), match[6]!];
      if (target === "TABLE") {
        if (verb === "REMOVE") {
          tables.delete(name);
          for (const [key, object] of objects) if (object.table === name) objects.delete(key);
          continue;
        }
        const stated = /\bSCHEMAFULL\b/i.test(rest) ? true : /\bSCHEMALESS\b/i.test(rest) ? false : undefined;
        const forces = option === "OVERWRITE" || (verb === "ALTER" && stated !== undefined);
        const table = tables.get(name) ?? { schemafull: stated ?? false, since: version, touched: new Map() };
        if (forces) table.schemafull = stated ?? false;
        const earlier = table.touched.get(version);
        table.touched.set(version, earlier
          // 同一脚本里先「不存在才新建」再 ALTER，两种情况都能纠正；中间夹着加字段则不算。
          ? { ...earlier, whenLoose: earlier.whenLoose || (earlier.whenMissing && forces) }
          : { whenMissing: verb === "DEFINE", whenLoose: forces });
        tables.set(name, table);
        continue;
      }
      const table = match[5];
      if (!table) continue;
      const kind = OBJECT_KINDS[target as keyof typeof OBJECT_KINDS];
      const key = `${table}|${kind}|${name}`;
      if (verb === "REMOVE") { objects.delete(key); continue; }
      const touched = tables.get(table)?.touched;
      if (touched && !touched.has(version)) touched.set(version, { whenMissing: false, whenLoose: false });
      if (verb === "ALTER") continue;
      const object = objects.get(key) ?? { table, kind, name, versions: [] };
      object.versions.push(version);
      objects.set(key, object);
    }
  }
  return { tables, objects };
}

export type TemplateDrift = {
  database: string;
  /** 表不存在或结构模式不对，且待执行的迁移不会先纠正它：迁移可能中途失败，必须拦下。 */
  blocking: string[];
  /** 缺字段、索引或事件：不会让迁移中止，只列出供处理。 */
  advisory: string[];
};

/** 只读：把一个工作区库与模板逐项比对。客户自建的表和多出的字段不在范围内。 */
export async function scanTemplateDrift(
  db: DriftQueryClient,
  namespace: string,
  database: string,
  catalog: TemplateCatalog,
): Promise<TemplateDrift> {
  await db.use({ namespace, database });
  const info = (await db.query("INFO FOR DB STRUCTURE;") as unknown[])[0] as
    { tables?: Array<{ name: string; schemafull: boolean }> } | undefined;
  if (!Array.isArray(info?.tables)) throw new Error("INFO FOR DB STRUCTURE 无 tables");
  const actual = new Map(info.tables.map((table) => [table.name, table.schemafull]));
  const version = actual.has("schema_version")
    ? Number(rows0(await db.query("SELECT VALUE version FROM schema_version:current;"))[0] ?? 0) : 0;
  const drift: TemplateDrift = { database, blocking: [], advisory: [] };
  const present: string[] = [];
  for (const [name, table] of catalog.tables) {
    if (table.since > version) continue;
    const schemafull = actual.get(name);
    if (schemafull !== undefined) present.push(name);
    if (schemafull === table.schemafull) continue;
    const next = [...table.touched].filter(([touched]) => touched > version).sort(([left], [right]) => left - right)[0]?.[1];
    if (schemafull === undefined ? next?.whenMissing : next?.whenLoose) continue;
    drift.blocking.push(schemafull === undefined ? `${name}(missing)` : `${name}(${schemafull ? "schemafull" : "schemaless"})`);
  }
  if (present.length === 0) return drift;
  const structures = await db.query(present.map((name) => `INFO FOR TABLE \`${name}\` STRUCTURE;`).join("\n")) as
    Array<Record<TemplateObject["kind"], Array<{ name: string }>>>;
  const existing = new Set(present.flatMap((name, index) => (["fields", "indexes", "events"] as const)
    .flatMap((kind) => structures[index]![kind].map((entry) => `${name}|${kind}|${plainName(entry.name)}`))));
  for (const [key, object] of catalog.objects) {
    if (!actual.has(object.table) || object.versions[0]! > version || existing.has(key)) continue;
    if (object.versions.some((defined) => defined > version)) continue;
    drift.advisory.push(`${object.table}.${object.name}(${object.kind})`);
  }
  return drift;
}

/** 只有恰好一个工作区有问题时，才能交给升级暂停处理；系统库和内容库的问题影响所有人。 */
export function canHoldInsteadOfFailing(databases: ReadonlySet<string>): boolean {
  return databases.size > 0 && databases.size < UPGRADE_HOLD_LIMIT && [...databases].every((database) => database.startsWith("ws_"));
}
