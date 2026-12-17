import { CONTENT_READER_ERRORS, type ContentReaderError } from "@surreal-ck/shared";
import type { ContentSearchFailurePhase } from "../content/search-exchange";
import type { ResearchQueryStage } from "./retrieval-timeout";

type TechnicalReason = "search_exchange_failed" | "reader_connect_failed" | "reader_authenticate_failed"
  | "window_factory_unavailable" | "platform_query_failed" | "platform_query_timeout";

const technicalReasons: readonly (TechnicalReason | ContentSearchFailurePhase)[] = [
  "search_exchange_failed", "reader_connect_failed", "reader_authenticate_failed", "window_factory_unavailable", "platform_query_failed", "platform_query_timeout",
  "exchange_sessions_failed", "membership_lookup_failed", "entitlement_lookup_failed", "catalog_lookup_failed",
  "idp_exchange_failed", "projection_write_failed",
];

export function logContentResearchUnavailable(
  reason: ContentReaderError | TechnicalReason | ContentSearchFailurePhase | "platform_error",
  stage?: ResearchQueryStage,
): void {
  const safe = (CONTENT_READER_ERRORS as readonly string[]).includes(reason)
    || (technicalReasons as readonly string[]).includes(reason) ? reason : "platform_error";
  // No caller, query, token, body, details object, or raw exception enters this log.
  console.info("[ai-research-window]", JSON.stringify({ reason: safe, ...(stage ? { stage } : {}) }));
}
