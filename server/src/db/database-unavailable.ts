import { CallTerminatedError, ConnectionUnavailableError, QueryError } from "surrealdb";

/**
 * Errors that mean the control-plane operation did not reach a usable SurrealDB
 * session. Keep this classifier narrow: authorization, validation and business
 * conflicts must retain their existing status and response.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof ConnectionUnavailableError || current instanceof CallTerminatedError) return true;
    if (current instanceof QueryError && current.isTimedOut) return true;
    if (typeof current !== "object") break;
    const candidate = current as {
      name?: unknown;
      message?: unknown;
      details?: unknown;
      cause?: unknown;
    };
    if (candidate.name === "ConnectionUnavailableError"
      || candidate.name === "CallTerminatedError"
      || candidate.name === "TimeoutError"
      || candidate.name === "TimedOut") return true;
    const details = candidate.details;
    if (details && typeof details === "object") {
      const kind = (details as { kind?: unknown }).kind;
      if (kind === "TimedOut" || kind === "ConnectionUnavailable") return true;
    }
    if (typeof candidate.message === "string" && /^(?:You must be connected to a SurrealDB instance|SurrealDB (?:root )?connection (?:is not initialized|is not available)|The call has been terminated because the connection was closed)/iu.test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}
