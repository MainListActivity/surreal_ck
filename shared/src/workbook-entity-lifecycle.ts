/** Stable, non-sensitive outcomes shared by normal write callers. No schema or authorization changes. */
export const WORKBOOK_WRITE_ARCHIVED = "workbook-write-archived";
export const WORKBOOK_WRITE_UNCONFIRMED = "workbook-write-unconfirmed";
export const RECORD_WRITE_ACTIVITY_VERBS = ["record.write", "record.create", "record.update"] as const;

type ErrorShape = { code?: unknown; name?: unknown; message?: unknown; kind?: unknown; details?: { kind?: unknown }; cause?: unknown; status?: unknown };
function errorShape(value: unknown): ErrorShape {
  if (typeof value === "string") return { message: value };
  return value !== null && typeof value === "object" ? value as ErrorShape : {};
}

/** Recognize the existing lifecycle event refusal, never expose arbitrary database text. */
export function isWorkbookWriteArchived(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let item = error; item != null && !seen.has(item); item = errorShape(item).cause) {
    seen.add(item);
    const { code, message } = errorShape(item);
    if (code === WORKBOOK_WRITE_ARCHIVED || message === WORKBOOK_WRITE_ARCHIVED) return true;
    if (typeof message === "string" && /^(?:Error while processing event [a-zA-Z0-9_-]+: )?(?:An error occurred: )?workbook:trash-read-only$/.test(message.trim())) return true;
  }
  return false;
}

/** Only call after a write attempt. An interruption or generic server failure does not prove rollback. */
export function isWriteOutcomeUnconfirmed(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let item = error; item != null && !seen.has(item); item = errorShape(item).cause) {
    seen.add(item);
    const { code, message, name, kind, details, status } = errorShape(item);
    if (code === WORKBOOK_WRITE_UNCONFIRMED || message === WORKBOOK_WRITE_UNCONFIRMED || kind === "Connection" || kind === "Internal" || details?.kind === "TimedOut") return true;
    if (typeof status === "number" && (status >= 500 || status === 408)) return true;
    if (typeof name === "string" && /^(?:CallTerminatedError|ConnectionUnavailableError|ImportWriteUnconfirmed|TimeoutError|AbortError|NetworkError)$/.test(name)) return true;
    if (typeof message === "string" && /^(?:The call has been terminated because the connection was closed|SurrealDB connection is not available|WebSocket .*closed|connection (?:was )?closed|Failed to fetch|NetworkError)(?:$|[.: ])/i.test(message.trim())) return true;
  }
  return false;
}

export function isRecordWriteActivityVerb(verb: string): boolean {
  return (RECORD_WRITE_ACTIVITY_VERBS as readonly string[]).includes(verb);
}
