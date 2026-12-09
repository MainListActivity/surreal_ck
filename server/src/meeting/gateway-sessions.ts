import { RecordId, type AccessRecordAuth, type Surreal } from "surrealdb";
import { closeSurrealBounded, createServerSurreal } from "../db/surreal-close";

const maxAge = 7 * 60_000;
const tokenMargin = 120_000;
const poolSize = 64;

export async function connectMeetingGateway(db: Surreal, url: string, auth: AccessRecordAuth) {
  // 按请求完成认证。显式 signin 会覆盖此配置，SDK 的后台定时器也可能清空 $auth。
  await db.connect(url, {
    namespace: auth.namespace,
    database: auth.database,
    reconnect: false,
    expiryMargin: tokenMargin / 1000,
    authentication: { when: "request", cache: { ttl: maxAge / 1000 }, resolve: () => auth },
  });
}

export async function meetingGatewayExpiry(db: Surreal, access: string): Promise<number> {
  const [[authenticated, exp]] = await db.query<[[boolean, number | undefined]]>(
    "RETURN [session::ac() = $accessName AND $auth = $credential, $token.exp];",
    { accessName: access, credential: new RecordId(access, "origin") },
  ).collect();
  const now = Date.now();
  if (!authenticated || typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= now) {
    throw new Error("会议网关未建立有效的数据库会话");
  }
  return Math.min(now + maxAge, exp * 1000 - tokenMargin);
}

type Connection = {
  db: Surreal;
  ready: Promise<void>;
  expires: number;
  inUse: number;
  provision: boolean;
};

export class MeetingGatewaySessions {
  private readonly connections = new Map<string, Connection>();

  constructor(private readonly connect: (db: Surreal, database: string, provision: boolean) => Promise<number>) {}

  private acquire(database: string, provision: boolean) {
    const now = Date.now();
    for (const [name, entry] of this.connections) {
      if (entry.expires <= now || (entry.expires !== Infinity && !entry.db.isConnected)) this.retire(name, entry);
    }
    const cached = this.connections.get(database);
    if (cached) return cached;
    if (this.connections.size >= poolSize) {
      const idle = [...this.connections].find(([, entry]) => entry.inUse === 0);
      if (idle) this.retire(...idle);
    }

    const db = createServerSurreal();
    const entry: Connection = {
      db, expires: Infinity, inUse: 0, provision,
      ready: this.connect(db, database, provision).then((expires) => { entry.expires = expires; }),
    };
    this.connections.set(database, entry);
    return entry;
  }

  private retire(database: string, entry: Connection) {
    if (this.connections.get(database) !== entry) return;
    this.connections.delete(database);
    if (!entry.inUse) void closeSurrealBounded(entry.db);
  }

  async use<T>(database: string, run: (db: Surreal) => Promise<T>, provision = false): Promise<T> {
    const entry = this.acquire(database, provision);
    entry.inUse++;
    try {
      try {
        await entry.ready;
      } catch (cause) {
        this.retire(database, entry);
        // 创建会议可以补配凭证，即使先到的读请求已经在尝试连接。
        if (provision && !entry.provision) return this.use(database, run, true);
        throw cause;
      }
      return await run(entry.db);
    } finally {
      entry.inUse--;
      if (!entry.inUse) {
        if (this.connections.get(database) !== entry) void closeSurrealBounded(entry.db);
        else if (!entry.db.isConnected || entry.expires <= Date.now()) this.retire(database, entry);
      }
    }
  }

  close() {
    for (const [database, entry] of this.connections) this.retire(database, entry);
  }
}
