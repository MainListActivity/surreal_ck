import { StringRecordId } from "surrealdb";
import type { SurrealConn } from "../../lib/surreal";

export const PAGE_SIZE = 50;

export async function listClaimFiles(db: Pick<SurrealConn, "query">, after?: string) {
  const cursor = after ? { cursor: new StringRecordId(after) } : {};
  const rows = await db.query<{ id: unknown; file_name: string }>(
    `SELECT id, file_name FROM claim_attachment ${after ? "WHERE id > $cursor" : ""} ORDER BY id LIMIT 51; /* redact */`,
    cursor,
  );
  return { files: rows.slice(0, PAGE_SIZE).map(row => ({ id: String(row.id), name: row.file_name })), more: rows.length > PAGE_SIZE };
}

export async function getClaimFile(slug: string, id: string, signal: AbortSignal, fetcher: (path: `/api/${string}`, init: RequestInit) => Promise<Response>) {
  const path: `/api/${string}` = `/api/workspaces/${encodeURIComponent(slug)}/claims-portal/attachments/${encodeURIComponent(id)}/download`;
  const res = await fetcher(path, { method: "GET", credentials: "omit", cache: "no-store", signal });
  if (!res.ok) throw new Error("download-failed");
  return res.blob();
}
