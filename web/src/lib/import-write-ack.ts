import { CallTerminatedError, ConnectionUnavailableError } from "surrealdb";

/** A transport error says nothing about COMMIT. Never reissue a write on this basis. */
export function isImportWriteUnconfirmed(error: unknown): boolean {
  return error instanceof CallTerminatedError || error instanceof ConnectionUnavailableError ||
    (error instanceof Error && (/^(?:CallTerminatedError|ConnectionUnavailableError|TimeoutError)$/.test(error.name) ||
      /^(?:The call has been terminated because the connection was closed|SurrealDB connection is not available|WebSocket .*closed)/i.test(error.message)));
}

export class ImportWriteUnconfirmed extends Error {}

/** Bounded, read-only reconciliation. Absence is not a rejection: COMMIT may still be in flight. */
export async function checkImportCommit<T>(
  read: () => Promise<T | null>,
  delays = [0, 750, 1_500, 3_000, 5_000, 8_000, 12_000, 18_000],
): Promise<T | null> {
  const timeout = Symbol("readback-timeout");
  for (const delay of delays) {
    if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        read().catch(() => null),
        new Promise<typeof timeout>((resolve) => { timer = setTimeout(() => resolve(timeout), 4_000); }),
      ]);
      if (result === timeout) return null; // Do not pile reads onto a stalled socket.
      if (result !== null) return result;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export type CsvCommitMarker = {
  workbookId: string;
  importedCount: number;
  skippedCount: number;
  fieldCount: number;
};

/** 仅记原事务 ID 及计数；不保留文件名、列名或内容。退出关闭标签页后自然清除。 */
export function csvCommitStore(storage: Storage | undefined, subject: string, database: string) {
  const key = "sck.pending-csv:" + JSON.stringify([subject, database]);
  function read(): CsvCommitMarker | null {
    try {
      const v: unknown = JSON.parse(storage?.getItem(key) ?? "null");
      if (!v || typeof v !== "object" || !("workbookId" in v) || typeof v.workbookId !== "string" ||
          !/^workbook:[0-9a-f]{16}$/.test(v.workbookId) || !("importedCount" in v) ||
          !("skippedCount" in v) || !("fieldCount" in v) ||
          ![v.importedCount, v.skippedCount, v.fieldCount].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return null;
      return v as CsvCommitMarker;
    } catch { return null; }
  }
  return {
    read,
    write(marker: CsvCommitMarker) {
      try { storage?.setItem(key, JSON.stringify(marker)); } catch { /* 内存核对仍然有效 */ }
    },
    clear(workbookId: string) {
      if (read()?.workbookId !== workbookId) return;
      try { storage?.removeItem(key); } catch { /* 不影响已确认结果 */ }
    },
  };
}

export type CsvCommitStore = ReturnType<typeof csvCommitStore>;
