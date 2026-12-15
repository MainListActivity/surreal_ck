import { QueryError } from "surrealdb";

/** .5/SDK 2.2.2 return a typed TimedOut detail. Never classify raw database error text. */
export function isResearchQueryTimeout(error: unknown): boolean {
  return error instanceof QueryError && error.isTimedOut;
}
