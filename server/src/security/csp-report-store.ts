import { createHash } from "node:crypto";
import { RecordId } from "surrealdb";
import { env } from "../env";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString } from "../db/surreal-values";
import type { NormalizedCspReport } from "./csp-report";

export const CSP_REPORT_RETENTION_DAYS = 14;
export const CSP_REPORT_MAX_ROWS = 1000;

export type CspReportStoreResult = "stored" | "at-cap";

export type CspReportAggregateView = Readonly<{
  host: string;
  directive: string;
  blockedUri: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}>;

type Queryable = { query(sql: string, params?: Record<string, unknown>): Promise<unknown> };
type SessionFactory = (database: string, namespace: string) => Promise<Queryable>;

function rows(result: unknown): Record<string, unknown>[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] as Record<string, unknown>[] : [];
}

function keyOf(report: NormalizedCspReport): RecordId {
  const digest = createHash("sha256")
    .update(`${report.sourceHost}\n${report.directive}\n${report.blockedUri}`)
    .digest("hex");
  return new RecordId("csp_report_aggregate", digest);
}

function mapRow(row: Record<string, unknown>): CspReportAggregateView | null {
  const host = typeof row.host === "string" ? row.host : null;
  const directive = typeof row.directive === "string" ? row.directive : null;
  const blockedUri = typeof row.blocked_uri === "string" ? row.blocked_uri : null;
  const count = typeof row.count === "number" && Number.isInteger(row.count) ? row.count : null;
  const firstSeenAt = toIsoDateTimeString(row.first_seen_at);
  const lastSeenAt = toIsoDateTimeString(row.last_seen_at);
  if (!host || !directive || !blockedUri || count === null || !firstSeenAt || !lastSeenAt) return null;
  return { host, directive, blockedUri, count, firstSeenAt, lastSeenAt };
}

export interface CspReportAggregateStore {
  increment(report: NormalizedCspReport): Promise<CspReportStoreResult>;
  list(limit: number): Promise<CspReportAggregateView[]>;
}

export async function deleteExpiredCspReportAggregates(db: Queryable): Promise<void> {
  await db.query(`DELETE csp_report_aggregate WHERE expires_at <= time::now();`);
}

/** _system 控制面聚合存储；表 PERMISSIONS NONE，只能由 root 维护路径读写。 */
export class SurrealCspReportAggregateStore implements CspReportAggregateStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly getSession: SessionFactory = getRootDatabaseSession,
    private readonly namespace = env.SURREAL_NS,
    private readonly maxRows = CSP_REPORT_MAX_ROWS,
  ) {}

  private async db(): Promise<Queryable> {
    return this.getSession("_system", this.namespace);
  }

  async increment(report: NormalizedCspReport): Promise<CspReportStoreResult> {
    // 生产是单个 Hono origin；串行化插入后计数/回收，避免并发新键同时越过聚合行数上限。
    const operation = this.queue.then(() => this.incrementOne(report));
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async incrementOne(report: NormalizedCspReport): Promise<CspReportStoreResult> {
    const db = await this.db();
    const params = {
      id: keyOf(report),
      host: report.sourceHost,
      directive: report.directive,
      blockedUri: report.blockedUri,
    };
    await deleteExpiredCspReportAggregates(db);
    const written = rows(await db.query(
      `INSERT INTO csp_report_aggregate {
        id: $id,
        host: $host,
        directive: $directive,
        blocked_uri: $blockedUri,
        count: 1,
        first_seen_at: time::now(),
        last_seen_at: time::now(),
        expires_at: time::now() + 14d
      } ON DUPLICATE KEY UPDATE
        count += 1,
        last_seen_at = time::now(),
        expires_at = time::now() + 14d
      RETURN AFTER;`,
      params,
    ))[0];
    // ON DUPLICATE 的既有行 count 至少会变成 2；count=1 因此可判定本次插入的是新聚合键。
    // 容量检查放在写入后才能保持唯一索引写路径不预查存在性；超出即删除刚插入的行。
    if (written?.count === 1) {
      const countRow = rows(await db.query(
        `SELECT count() AS aggregate_count FROM csp_report_aggregate GROUP ALL;`,
      ))[0];
      const aggregateCount = typeof countRow?.aggregate_count === "number" ? countRow.aggregate_count : 0;
      if (aggregateCount > this.maxRows) {
        await db.query(`DELETE ONLY $id;`, { id: params.id });
        return "at-cap";
      }
    }
    return "stored";
  }

  async list(limit: number): Promise<CspReportAggregateView[]> {
    const db = await this.db();
    await deleteExpiredCspReportAggregates(db);
    const result = await db.query(
      `SELECT host, directive, blocked_uri, count, first_seen_at, last_seen_at
       FROM csp_report_aggregate
       WHERE expires_at > time::now()
       ORDER BY last_seen_at DESC
       LIMIT $limit;`,
      { limit },
    );
    return rows(result).flatMap((row) => {
      const mapped = mapRow(row);
      return mapped ? [mapped] : [];
    });
  }
}
