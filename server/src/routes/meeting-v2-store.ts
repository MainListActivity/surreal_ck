import { createHmac } from "node:crypto";
import { DateTime, RecordId, type Surreal } from "surrealdb";
import { env } from "../env";
import { getRootDatabaseSession } from "../db/root-connection";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { connectMeetingGateway, MeetingGatewaySessions, meetingGatewayExpiry } from "../meeting/gateway-sessions";
import type { MeetingRoomState, MeetingStore } from "./meeting-v2-state";
import { assertWorkspaceWritable } from "../workspaces/workspace-write-access";

const gatewayAccess = "meeting_v2_gateway";

export class SurrealMeetingStore implements MeetingStore {
  readonly #sessions = new MeetingGatewaySessions((db, database, provision) => this.#connect(db, database, provision));

  constructor(
    private readonly key: string,
    private readonly config: {
      url: string;
      namespace: string;
      credentialSession: typeof getRootDatabaseSession;
      checkWritable?: typeof assertWorkspaceWritable;
    } = { url: env.SURREAL_URL, namespace: env.SURREAL_NS, credentialSession: getRootDatabaseSession, checkWritable: assertWorkspaceWritable },
  ) {}

  async #connect(db: Surreal, database: string, provision: boolean): Promise<number> {
    const { namespace, url, credentialSession } = this.config;
    const proof = createHmac("sha256", this.key).update(`meeting-v2-gateway:${database}`).digest("hex");
    if (provision) {
      const root = await credentialSession(database, namespace);
      await root.query("UPSERT meeting_v2_gateway:origin SET proof = $proof", { proof });
    }
    await connectMeetingGateway(db, url, { namespace, database, access: gatewayAccess, variables: { proof } });
    return meetingGatewayExpiry(db, gatewayAccess);
  }

  async read(database: string, id: string) {
    return this.#sessions.use(database, async (db) => {
      const [row] = await db.query<[null | { revision: number; state: MeetingRoomState }]>(
        "SELECT revision, state FROM ONLY $id", { id: new RecordId("meeting_v2_room", id) },
      ).collect();
      return row ?? null;
    });
  }

  async write(database: string, id: string, revision: number | null, state: MeetingRoomState): Promise<boolean> {
    // Existing rooms persist participant leases. Creation always carries a null revision.
    await this.config.checkWritable?.(database, revision === null ? undefined : "ongoing-meeting");
    const params = {
      id: new RecordId("meeting_v2_room", id),
      state,
      expires: new DateTime(new Date(state.expires + 60 * 60_000)),
      revision,
    };
    return this.#sessions.use(database, async (db) => {
      try {
        if (revision === null) {
          const [rows] = await db.query<[unknown[]]>(
            "CREATE $id SET revision = 0, state = $state, expires_at = $expires", params,
          ).collect();
          await db.query("DELETE meeting_v2_room WHERE expires_at <= time::now() RETURN NONE").collect();
          return rows.length === 1;
        }
        const [rows] = await db.query<[unknown[]]>(
          "UPDATE $id SET revision += 1, state = $state WHERE revision = $revision RETURN VALUE id", params,
        ).collect();
        return rows.length === 1;
      } catch (error) {
        if (isAtomicConflict(error)) return false;
        throw error;
      }
    }, revision === null);
  }

  close() {
    this.#sessions.close();
  }
}
