import { createHash, createHmac } from "node:crypto";
import { RecordId, type SurrealSession } from "surrealdb";
import { env } from "../env";
import { HttpError } from "../http-error";
import { connectMeetingGateway, MeetingGatewaySessions, meetingGatewayExpiry } from "../meeting/gateway-sessions";
import type { RosterQuery } from "../meeting/roster-gateway";
import { retryAtomicConflict } from "./atomic-conflict-retry";
import { getRootDatabaseSession } from "./root-connection";

const access = "system_workbook";
const credential = new RecordId(access, "origin");
const unavailable = () => new HttpError(503, "system-workbook-unavailable", "系统工作簿绑定会话暂不可用");

type Config = {
  url: string;
  namespace: string;
  secret: string;
  getMaintenance: (database: string, namespace: string) => Promise<Pick<SurrealSession, "update">>;
};

export function createSystemWorkbookSessions(config: Config = {
  url: env.SURREAL_URL, namespace: env.SURREAL_NS, secret: env.IDP_HOOK_SECRET, getMaintenance: getRootDatabaseSession,
}) {
  const sessions = new MeetingGatewaySessions(async (db, database) => {
    if (!/^ws_[a-z0-9_]+$/u.test(database)) throw unavailable();
    const { url, namespace, secret } = config;
    const proof = createHmac("sha256", secret).update(JSON.stringify([access, namespace, database])).digest("hex");
    try {
      await connectMeetingGateway(db, url, { namespace, database, access, variables: { proof } });
      try {
        return await meetingGatewayExpiry(db, access);
      } catch {
        const maintenance = await config.getMaintenance(database, namespace);
        const verifier = createHash("sha256").update(proof).digest("hex");
        if (!await retryAtomicConflict(() => maintenance.update(credential).merge({ verifier }))) throw unavailable();
        return await meetingGatewayExpiry(db, access);
      }
    } catch {
      throw unavailable();
    }
  });
  return {
    session(database: string): RosterQuery {
      return { query: (sql, vars) => sessions.use(database, (db) => db.query(sql, vars).collect()) };
    },
    close: () => sessions.close(),
  };
}

export const systemWorkbookSessions = createSystemWorkbookSessions();
