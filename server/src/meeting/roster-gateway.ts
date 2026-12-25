import { createHash, createHmac } from "node:crypto";
import { RecordId, type Surreal, type SurrealSession } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { HttpError } from "../http-error";
import { connectMeetingGateway, MeetingGatewaySessions, meetingGatewayExpiry } from "./gateway-sessions";

export type RosterQuery = { query(sql: string, vars?: Record<string, unknown>): Promise<unknown> };
const rosterGatewayPrefix = "/internal/roster-meeting";
export const rosterRowsApi = `${rosterGatewayPrefix}/rows`;
export const rosterArchiveApi = `${rosterGatewayPrefix}/archive`;

export async function callRosterGateway<T>(db: RosterQuery, operation: "rows" | "sheets" | "archive" | "voting-basis" | "receipt-tally" | "archived-tally" | "corrections", body: Record<string, unknown>) {
  const [response] = await db.query("RETURN api::invoke($path, { method: 'post', body: $body });", {
    path: `${rosterGatewayPrefix}/${operation}`, body,
  }) as [{ status: number; body: T }];
  return response;
}
type Config = {
  url: string;
  namespace: string;
  credentialSession: (database: string, namespace: string) => Promise<Pick<SurrealSession, "update">>;
};
const access = "roster_meeting_gateway";
const credential = new RecordId(access, "origin");
const unavailable = () => new HttpError(503, "meeting-roster-gateway-unavailable", "会议数据库会话暂不可用");

export class RosterMeetingGateway {
  private readonly sessions = new MeetingGatewaySessions((db, database) => this.connect(db, database));

  constructor(private readonly key: () => string | undefined, private readonly config: Config) {}

  private async connect(db: Surreal, database: string): Promise<number> {
    const key = this.key();
    if (!key || !/^ws_[a-z0-9_]+$/u.test(database)) throw unavailable();
    const { url, namespace, credentialSession } = this.config;
    const proof = createHmac("sha256", key).update(JSON.stringify([access, namespace, database])).digest("hex");
    try {
      await connectMeetingGateway(db, url, { namespace, database, access, variables: { proof } });
      try {
        return await meetingGatewayExpiry(db, access);
      } catch {
        const root = await credentialSession(database, namespace);
        const verifier = createHash("sha256").update(proof).digest("hex");
        // 只更新迁移创建的固定凭证槽。库未迁移时，UPDATE 不会创建记录。
        if (!await retryAtomicConflict(() => root.update(credential).merge({ verifier }))) throw unavailable();
        return await meetingGatewayExpiry(db, access);
      }
    } catch {
      throw unavailable();
    }
  }

  async session(database: string): Promise<RosterQuery> {
    return { query: (sql, vars) => this.sessions.use(database, (db) => db.query(sql, vars).collect()) };
  }

  close() {
    this.sessions.close();
  }
}

const gateway = new RosterMeetingGateway(() => env.MEETING_ROSTER_PEPPER ?? env.MEETING_EVIDENCE_MASTER_KEY, {
  url: env.SURREAL_URL,
  namespace: env.SURREAL_NS,
  credentialSession: getRootDatabaseSession,
});

export const getRosterMeetingSession = (database: string) => gateway.session(database);

// INFO FOR QUOTA 属于配额控制面，RECORD 会话只接受引擎对 DML 的配额裁决。
export async function readRosterMeetingQuota(database: string) {
  return new SurrealNativeQuotaClient(await getRootDatabaseSession(database)).info(database);
}
