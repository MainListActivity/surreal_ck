import { QueryError } from "surrealdb";

export type ResearchQueryStage = "keyword_scope" | "keyword_match" | "embedding_profile"
  | "semantic_hnsw" | "semantic_exact" | "semantic_facets"
  | "evidence_gate" | "evidence_version" | "evidence_article" | "evidence_citation";

class ResearchQueryTimeout extends Error {
  constructor(readonly stage: ResearchQueryStage) { super("platform query timed out"); }
}

/** .5/SDK 2.2.2 return a typed TimedOut detail. Never classify raw database error text. */
export function isResearchQueryTimeout(error: unknown): boolean {
  return error instanceof ResearchQueryTimeout || (error instanceof QueryError && error.isTimedOut);
}

export function researchQueryTimeoutStage(error: unknown): ResearchQueryStage | undefined {
  return error instanceof ResearchQueryTimeout ? error.stage : undefined;
}

/** Keep the exact SQL phase without retaining the SDK message or query bindings. */
export async function runResearchQuery<T>(stage: ResearchQueryStage, query: () => PromiseLike<T>): Promise<T> {
  try { return await query(); }
  catch (error) {
    if (error instanceof QueryError && error.isTimedOut) throw new ResearchQueryTimeout(stage);
    throw error;
  }
}
