import { loadPlatformContentScripts, type PlatformContentSchemaScript } from "@surreal-ck/shared/platform-content-schema";
import { env } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { annotateMigrationError, runMigrationSqlWithConflictRetry } from "../db/migration-sql-retry";
import { writeMigrationCheckpoint } from "../db/migration-checkpoint";
import { withRootDatabaseSessions } from "../db/root-connection";
import { BoundExcluded, RecordId, RecordIdRange, StringRecordId } from "surrealdb";
import { toSurrealNone } from "../db/surreal-values";

export type PlatformContentSchemaClient = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type EnsurePlatformContentSchemaOptions = {
  namespace?: string;
  database?: string;
  loadScripts?: () => Promise<PlatformContentSchemaScript[]>;
  readinessOnly?: boolean;
  leaseOwner?: string;
};

export type EnsurePlatformContentSchemaResult = {
  fromVersion: number;
  toVersion: number;
  appliedVersions: number[];
};

const DEFAULT_DATABASE = "platform_content";

type FacetRow = {
  id?: unknown; item?: unknown; version?: unknown; kind?: unknown;
  jurisdiction?: unknown; published_on?: unknown; effective_on?: unknown;
};

/** Add safe facet rows for versions published before the search schema existed. */
async function backfillSearchFacets(db: PlatformContentSchemaClient): Promise<void> {
  let cursor: StringRecordId | null = null;
  while (true) {
    const result = await db.query(
      `SELECT id, item, version, item.kind AS kind, version.source.jurisdiction AS jurisdiction,
        version.published_on AS published_on,
        version.content_kind_payload.legislation.effectiveOn AS effective_on
        FROM content_publication_projection ${cursor ? "WHERE id > $cursor" : ""}
        ORDER BY id ASC LIMIT 500;`,
      cursor ? { cursor } : {},
    );
    const records = Array.isArray(result) && Array.isArray(result[0]) ? result[0] as FacetRow[] : [];
    for (const row of records) {
      if (!row.id || !row.item || !row.version || typeof row.kind !== "string") {
        throw new Error("published content is missing search facet identity");
      }
      const item = new StringRecordId(String(row.item));
      const version = new StringRecordId(String(row.version));
      const existing = await db.query("SELECT id FROM content_search_facet WHERE item = $item LIMIT 1;", { item });
      if (Array.isArray(existing) && Array.isArray(existing[0]) && existing[0].length > 0) continue;
      await retryAtomicConflict(() => db.query(`CREATE content_search_facet CONTENT {
        item: $item, version: $version, kind: $kind, jurisdiction: $jurisdiction,
        published_on: $publishedOn, effective_on: $effectiveOn
      };`, {
        item, version, kind: row.kind,
        jurisdiction: toSurrealNone(typeof row.jurisdiction === "string" ? row.jurisdiction : null),
        publishedOn: toSurrealNone(typeof row.published_on === "string" ? row.published_on : null),
        effectiveOn: toSurrealNone(typeof row.effective_on === "string" ? row.effective_on : null),
      }));
    }
    if (records.length < 500) return;
    cursor = new StringRecordId(String(records.at(-1)!.id));
  }
}

const CITATION_PAGE_SIZE = 64;

/** Backfill only immutable pointers, without one global DDL materialization transaction. */
async function backfillCitationRetrieval(db: PlatformContentSchemaClient): Promise<void> {
  const sourceTable = "content_citation";
  const lookupTable = "content_citation_retrieval";
  for (let pass = 0; pass < 2; pass++) {
    let range = new RecordIdRange(sourceTable, undefined, undefined);
    for (;;) {
      const result = await db.query(
        `SELECT id, document_version FROM $range LIMIT ${CITATION_PAGE_SIZE};`, { range },
      );
      if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("invalid citation backfill page");
      const batch = result[0].map((row: { id?: unknown; document_version?: unknown }) => {
        const citation = row?.id;
        const version = row?.document_version;
        if (!(citation instanceof RecordId) || citation.table.name !== sourceTable
          || !(version instanceof RecordId) || version.table.name !== "content_version") {
          throw new Error("invalid citation backfill identity");
        }
        // Match record::id() in the INSERT event; SDK and engine can print
        // the same record with different quoting (e.g. a leading digit).
        return { id: new RecordId(lookupTable, citation.id), version, citation };
      });
      if (batch.length) {
        await retryAtomicConflict(() =>
          db.query("INSERT IGNORE INTO content_citation_retrieval $batch;", { batch }));
      }
      if (batch.length < CITATION_PAGE_SIZE) break;
      const next = new RecordIdRange(sourceTable, new BoundExcluded(batch.at(-1)!.citation.id), undefined);
      if (next.equals(range)) throw new Error("citation backfill cursor did not advance");
      range = next;
    }

    // A publisher transaction that began before the event was installed may become
    // visible after its key was passed. Give that case one additional idempotent pass.
    // A single read statement gives the two counts the same snapshot.
    const result = await db.query(
      `RETURN {
        source: (SELECT VALUE count() FROM content_citation GROUP ALL)[0] ?? 0,
        lookup: (SELECT VALUE count() FROM content_citation_retrieval GROUP ALL)[0] ?? 0
      };`,
    );
    const totals = Array.isArray(result) ? result[0] : null;
    if (!totals || typeof totals !== "object") throw new Error("invalid citation backfill counts");
    const count = (value: unknown) => typeof value === "number" || typeof value === "bigint" ? Number(value) : NaN;
    const sourceCount = count(Reflect.get(totals, "source"));
    const lookupCount = count(Reflect.get(totals, "lookup"));
    if (Number.isSafeInteger(sourceCount) && sourceCount >= 0 && sourceCount === lookupCount) return;
  }
  throw new Error("citation backfill count mismatch");
}

function readVersionResult(result: unknown): number {
  const firstResult = Array.isArray(result) ? result[0] : undefined;
  const firstRow = Array.isArray(firstResult) ? firstResult[0] : undefined;
  const value = firstRow && typeof firstRow === "object" ? Reflect.get(firstRow, "version") : undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

async function readCurrentVersion(db: PlatformContentSchemaClient): Promise<number> {
  try {
    return readVersionResult(await db.query("SELECT version FROM platform_content_schema_version:current;"));
  } catch {
    return 0;
  }
}

async function ensurePlatformContentSchemaWithClient(
  client: PlatformContentSchemaClient,
  namespace: string,
  database: string,
  loadScripts: () => Promise<PlatformContentSchemaScript[]>,
  { readinessOnly = false, leaseOwner }: Pick<EnsurePlatformContentSchemaOptions, "readinessOnly" | "leaseOwner">,
): Promise<EnsurePlatformContentSchemaResult> {
  if (!readinessOnly) await client.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
  await client.use({ namespace, database });
  const fromVersion = await readCurrentVersion(client);
  const scripts = await loadScripts();
  const pending = scripts.filter((script) => script.version > fromVersion);
  if (readinessOnly && pending.length) {
    throw new Error(`Platform content schema is not ready (version ${fromVersion})`);
  }
  const appliedVersions: number[] = [];
  for (const script of pending) {
    await runMigrationSqlWithConflictRetry(client, script.sql, script.version);
    if (script.version === 7) await backfillSearchFacets(client);
    if (script.version === 13) await backfillCitationRetrieval(client);
    try {
      await retryAtomicConflict(() => writeMigrationCheckpoint(client, {
        target: "platform_content", database, version: script.version, leaseOwner,
        readCurrentVersion: () => readCurrentVersion(client),
      }));
    } catch (error) {
      annotateMigrationError(error, script.version, 0);
    }
    appliedVersions.push(script.version);
  }
  return { fromVersion, toVersion: scripts.at(-1)?.version ?? fromVersion, appliedVersions };
}

/** 在独立 database 以连续版本安全应用平台内容 schema。 */
export async function ensurePlatformContentSchema(
  db?: PlatformContentSchemaClient,
  options: EnsurePlatformContentSchemaOptions = {},
): Promise<EnsurePlatformContentSchemaResult> {
  const namespace = options.namespace ?? env.SURREAL_NS;
  const database = options.database ?? env.CONTENT_DATABASE ?? DEFAULT_DATABASE;
  if (database === "_system") throw new Error("platform content must use an isolated database");
  const loadScripts = options.loadScripts ?? (() => loadPlatformContentScripts());
  if (db) return ensurePlatformContentSchemaWithClient(db, namespace, database, loadScripts, options);
  // 独立作用域会话由 root session source 认证后再选库；不能直接 fork 已选库的 root
  // 默认会话（SDK fork 恢复顺序会在 guest 禁用下先回放未认证 USE）。
  return withRootDatabaseSessions(async (get) =>
    ensurePlatformContentSchemaWithClient(await get(database, namespace), namespace, database, loadScripts, options)
  );
}
