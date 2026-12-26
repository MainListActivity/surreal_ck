import { isDeepStrictEqual } from "node:util";
import { BoundExcluded, DateTime, RecordId, RecordIdRange, StringRecordId } from "surrealdb";

export const CONTENT_MIGRATION_TABLES = [
  "content_source",
  "source_license_revision",
  "content_item",
  "content_source_record",
  "content_version",
  "legal_article_version",
  "content_citation",
  "citation_resolution",
  "cites_article",
  "cites_legislation",
  "ingestion_batch",
  "ingestion_entry",
  "validation_revision",
  "publication_request",
  "publication_item_result",
  "publication_event",
  "content_publication_projection",
  "platform_content_audit_event",
] as const;

type Row = Record<string, unknown>;
type RecordKey = RecordId | StringRecordId;
type Queryable = { query(sql: string, params?: Record<string, unknown>): Promise<unknown> };
export type MigrationTarget = Queryable & {
  select(id: RecordKey): PromiseLike<unknown>;
  create(id: RecordKey): { content(data: Row): PromiseLike<unknown> };
  relate(from: RecordKey, edge: RecordId, to: RecordKey, data: Row): PromiseLike<unknown>;
  upsert(id: StringRecordId): { content(data: Row): PromiseLike<unknown> };
};
export type ContentMigrationSummary = Record<(typeof CONTENT_MIGRATION_TABLES)[number], number>;

const CONTENT_REFERENCE_FIELDS = {
  content_source: [],
  source_license_revision: ["source"],
  content_item: ["current_version"],
  content_source_record: ["source", "item"],
  content_version: ["item", "source"],
  legal_article_version: ["regulation_version"],
  content_citation: ["document_version"],
  citation_resolution: ["citation"],
  cites_article: ["in", "out", "resolution_revision"],
  cites_legislation: ["in", "out", "resolution_revision"],
  ingestion_batch: ["supersedes_batch"],
  ingestion_entry: ["batch", "target_item", "expected_version"],
  validation_revision: ["entry"],
  publication_request: ["batch"],
  publication_item_result: ["request", "version"],
  publication_event: ["request", "entry", "item", "version"],
  content_publication_projection: ["item", "version"],
  platform_content_audit_event: ["batch", "entry"],
} as const satisfies Record<(typeof CONTENT_MIGRATION_TABLES)[number], readonly string[]>;

function rows(result: unknown): Row[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("content migration query failed");
  return result[0].filter((row): row is Row => row !== null && typeof row === "object" && !Array.isArray(row));
}

function recordId(value: unknown): RecordKey {
  // The SDK already decoded the native key. Do not round-trip it through SurrealQL display syntax.
  if (value instanceof RecordId && /^[a-z_]+$/u.test(value.table.name)) return value;
  const valueText = String(value);
  if (!/^[a-z_]+:[^\s]+$/u.test(valueText)) throw new Error(`invalid content record ID: ${valueText}`);
  return new StringRecordId(valueText);
}

function relationId(value: unknown, table: string): RecordId {
  if (!(value instanceof RecordId) || value.table.name !== table) {
    throw new Error("invalid content relation ID");
  }
  // toString() is a SurrealQL representation, not a raw key: numeric-leading
  // strings gain delimiters, and integer or composite keys have their own types.
  // RELATE accepts the native typed ID; preserve it verbatim.
  return value;
}

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === "object") {
    const name = value.constructor?.name;
    if (name === "RecordId" || name === "StringRecordId" || name === "DateTime") return String(value);
    return Object.fromEntries(Object.entries(value as Row)
      .filter(([key]) => key !== "updated_at" && key !== "last_seen_at")
      .map(([key, child]) => [key, comparable(child)]));
  }
  return value;
}

function assertSame(source: Row, target: Row, table: string): void {
  if (!isDeepStrictEqual(comparable(source), comparable(target))) {
    throw new Error(`content migration mismatch in ${table}/${String(source.id)}`);
  }
}

async function allRows(db: Queryable, table: string): Promise<Row[]> {
  const pageSize = 8;
  const output: Row[] = [];
  let range = new RecordIdRange(table, undefined, undefined);
  for (;;) {
    const page = rows(await db.query(`SELECT * FROM $range LIMIT ${pageSize};`, { range }));
    output.push(...page);
    if (page.length < pageSize) return output;
    const last = page.at(-1)?.id;
    if (!(last instanceof RecordId) || last.table.name !== table) {
      throw new Error(`invalid pagination cursor for ${table}`);
    }
    const next = new RecordIdRange(table, new BoundExcluded(last.id), undefined);
    if (next.equals(range)) throw new Error(`pagination did not advance for ${table}`);
    range = next;
  }
}

async function countRows(db: Queryable, table: string): Promise<number> {
  const result = await db.query(`SELECT VALUE count() FROM ${table} GROUP ALL;`);
  if (!Array.isArray(result) || !Array.isArray(result[0]) || result[0].length > 1) {
    throw new Error(`cannot count content records in ${table}`);
  }
  const count: unknown = result[0].length === 0 ? 0 : result[0][0];
  if (!((typeof count === "number" && Number.isSafeInteger(count)) || typeof count === "bigint") || count < 0) {
    throw new Error(`invalid content record count in ${table}`);
  }
  const numeric = Number(count);
  if (!Number.isSafeInteger(numeric)) throw new Error(`invalid content record count in ${table}`);
  return numeric;
}

async function* scanRowPages(db: Queryable, table: string, pageSize = 16): AsyncGenerator<Row[]> {
  let range = new RecordIdRange(table, undefined, undefined);
  for (;;) {
    const page = rows(await db.query(`SELECT * FROM $range LIMIT ${pageSize};`, { range }));
    yield page;
    if (page.length < pageSize) return;
    const last = page.at(-1)?.id;
    if (!(last instanceof RecordId) || last.table.name !== table) {
      throw new Error(`invalid pagination cursor for ${table}`);
    }
    const next = new RecordIdRange(table, new BoundExcluded(last.id), undefined);
    if (next.equals(range)) throw new Error(`pagination did not advance for ${table}`);
    range = next;
  }
}

async function fetchRowsById(db: Queryable, ids: readonly RecordKey[]): Promise<Map<string, Row>> {
  if (ids.length === 0) return new Map();
  const fetched = rows(await db.query("SELECT * FROM $ids;", { ids }));
  return new Map(fetched.map((row) => [String(row.id), row]));
}

const CONTENT_TABLE_NAMES = new Set<string>(CONTENT_MIGRATION_TABLES);

async function verifyReferenceBatch(
  target: Queryable,
  references: ReadonlyArray<{ from: string; field: string; to: string }>,
): Promise<void> {
  if (references.length === 0) return;
  const contentReferences = references.filter((reference) => CONTENT_TABLE_NAMES.has(reference.to.split(":", 1)[0] ?? ""));
  const ids = [...new Map(contentReferences.flatMap((reference) => {
    try {
      return [[reference.to, new StringRecordId(reference.to)] as const];
    } catch {
      return [];
    }
  })).values()];
  const existing = new Set(rows(await target.query("SELECT VALUE id FROM $ids;", { ids })).map((id) => String(id)));
  for (const reference of references) {
    if (!CONTENT_TABLE_NAMES.has(reference.to.split(":", 1)[0] ?? "") || !existing.has(reference.to)) {
      throw new Error(`broken migrated reference ${reference.from}.${reference.field} -> ${reference.to}`);
    }
  }
}

/** Startup permits new target-only writes but still verifies every frozen legacy row. */
export async function verifyLegacyContentCopy(
  source: Queryable,
  target: Queryable,
  allowAdditionalTargetRows = false,
): Promise<ContentMigrationSummary> {
  const summary = {} as ContentMigrationSummary;
  const referenceBatchSize = 128;
  for (const table of CONTENT_MIGRATION_TABLES) {
    const sourceCount = await countRows(source, table);
    const targetCount = await countRows(target, table);
    if ((!allowAdditionalTargetRows && targetCount !== sourceCount)
      || (allowAdditionalTargetRows && targetCount < sourceCount)) {
      throw new Error(`content migration count mismatch in ${table}: ${sourceCount} != ${targetCount}`);
    }

    const references: Array<{ from: string; field: string; to: string }> = [];
    let verifiedRows = 0;
    for await (const sourcePage of scanRowPages(source, table)) {
      const ids = sourcePage.map((row) => {
        if (row.id instanceof RecordId) return row.id;
        const id = String(row.id);
        try {
          return new StringRecordId(id);
        } catch {
          throw new Error(`invalid content record ID: ${id}`);
        }
      });
      const targetById = await fetchRowsById(target, ids);
      for (const sourceRow of sourcePage) {
        const id = String(sourceRow.id);
        const targetRow = targetById.get(id);
        if (!targetRow) throw new Error(`missing migrated record in ${table}/${id}`);
        assertSame(sourceRow, targetRow, table);
        for (const field of CONTENT_REFERENCE_FIELDS[table]) {
          const value = sourceRow[field];
          if (value !== null && value !== undefined) {
            references.push({ from: id, field, to: String(value) });
          }
        }
      }
      if (references.length >= referenceBatchSize) {
        await verifyReferenceBatch(target, references.splice(0, references.length));
      }
      verifiedRows += sourcePage.length;
    }
    await verifyReferenceBatch(target, references);
    if (verifiedRows !== sourceCount) {
      throw new Error(`content migration count mismatch in ${table}: ${verifiedRows} != ${targetCount}`);
    }
    summary[table] = sourceCount;
  }
  return summary;
}

/** Call only after all legacy writers are frozen; repeat to resume a partial copy. */
export async function migrateLegacyPlatformContent(input: Readonly<{
  source: Queryable;
  target: MigrationTarget;
  writesFrozen: boolean;
}>): Promise<ContentMigrationSummary> {
  if (!input.writesFrozen) throw new Error("legacy content writes must be frozen before migration");
  for (const table of CONTENT_MIGRATION_TABLES) {
    const sourceRows = await allRows(input.source, table);
    for (const source of sourceRows) {
      const edge = table === "cites_article" || table === "cites_legislation"
        ? relationId(source.id, table) : undefined;
      const id = edge ?? recordId(source.id);
      const existingValue = await input.target.select(id);
      const existing = existingValue && typeof existingValue === "object" ? existingValue as Row : undefined;
      if (!existing) {
        const { id: _id, ...content } = source;
        if (edge) {
          const { in: from, out: to, ...properties } = content;
          await input.target.relate(recordId(from), edge, recordId(to), properties);
        } else {
          await input.target.create(id).content(content);
        }
      } else {
        assertSame(source, existing, table);
      }
    }
  }
  const summary = await verifyLegacyContentCopy(input.source, input.target);
  await input.target.upsert(new StringRecordId("content_migration_state:legacy")).content({
    source_database: "_system",
    verified_at: new DateTime(new Date()),
    summary,
  });
  return summary;
}

/**
 * The marker row is written only after a successful strict verification, so its
 * presence means the one-shot frozen copy already completed. Post-cutover the
 * target database legitimately gains new rows, which would fail the strict
 * equal-count verification on every subsequent deploy.
 */
export async function legacyContentMigrationCompleted(target: Queryable): Promise<boolean> {
  const marker = rows(await target.query("SELECT * FROM content_migration_state:legacy;"))[0];
  return marker?.source_database === "_system" && marker.verified_at != null;
}

export async function migrateLegacyPlatformContentIfNeeded(input: Readonly<{
  source: Queryable;
  target: MigrationTarget;
  writesFrozen: boolean;
}>): Promise<ContentMigrationSummary | "already-migrated"> {
  if (!input.writesFrozen) throw new Error("legacy content writes must be frozen before migration");
  if (await legacyContentMigrationCompleted(input.target)) return "already-migrated";
  return migrateLegacyPlatformContent(input);
}

/** `deepVerify: false` 只要求迁移已完成校验（标记带 verified_at），不逐行比对；逐行比对可能耗时数分钟。 */
export async function assertLegacyContentMigrated(
  source: Queryable,
  target: Queryable,
  options: Readonly<{ deepVerify?: boolean }> = {},
): Promise<void> {
  const info = await source.query("INFO FOR DB;");
  const metadata = Array.isArray(info) ? info[0] : undefined;
  const defined = metadata && typeof metadata === "object" ? Reflect.get(metadata, "tables") : undefined;
  if (!defined || typeof defined !== "object") throw new Error("cannot inspect legacy database tables");
  let hasLegacyRecords = false;
  for (const table of CONTENT_MIGRATION_TABLES) {
    if (!Object.hasOwn(defined, table)) continue;
    const result = await source.query(`SELECT VALUE count() FROM ${table} GROUP ALL;`);
    if (!Array.isArray(result) || !Array.isArray(result[0]) || result[0].length > 1) {
      throw new Error(`cannot count legacy records in ${table}`);
    }
    const count: unknown = result[0].length === 0 ? 0 : result[0][0];
    if (!((typeof count === "number" && Number.isSafeInteger(count)) || typeof count === "bigint") || count < 0) {
      throw new Error(`invalid legacy record count in ${table}`);
    }
    if (count > 0) {
      hasLegacyRecords = true;
      break;
    }
  }
  if (!hasLegacyRecords) return;
  const marker = rows(await target.query("SELECT * FROM content_migration_state:legacy;"))[0];
  if (!marker || marker.source_database !== "_system") {
    throw new Error("legacy platform content exists in _system; run the frozen-write migration before switching the publisher");
  }
  if (options.deepVerify === false && marker.verified_at != null) return;
  await verifyLegacyContentCopy(source, target, true);
}
