import type { SurrealConn } from "./surreal";

type WorkbookRecord = Record<string, unknown>;
type Reader = Pick<SurrealConn, "query" | "isAuthenticatedWith">;

export async function readWorkbooks(conn: Reader) {
  return conn.query<WorkbookRecord>("SELECT * FROM workbook WHERE lifecycle = NONE OR lifecycle = 'active' ORDER BY updated_at DESC", undefined, { signal: AbortSignal.timeout(30_000) });
}

// 一次登录、同一个已认证连接、同一张票。页面从未消费时也不把结果留在模块级缓存中。
export type InitialWorkbooks = (active: Reader) => Promise<WorkbookRecord[] | undefined>;

export function startWorkbookRead(conn: Reader, currentToken: () => string | null): InitialWorkbooks | undefined {
  let token = currentToken();
  if (!token || !conn.isAuthenticatedWith?.(token)) return;
  let pending: Promise<WorkbookRecord[] | undefined> | undefined = readWorkbooks(conn).catch(() => undefined);
  return async (active) => {
    const request = pending;
    pending = undefined;
    const expected = token;
    token = null;
    if (!request || !expected || active !== conn) return;
    const records = await request;
    return currentToken() === expected && conn.isAuthenticatedWith?.(expected) ? records : undefined;
  };
}
