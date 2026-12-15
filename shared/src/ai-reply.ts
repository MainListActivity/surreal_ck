import { z } from "zod";

// Application feedback travels separately from the model's text and source quotations.
export const AiReplyNoticeSchema = z.discriminatedUnion("code", [
  z.object({ code: z.enum([
    "noReply", "noProposal", "noMatch", "noResources", "proposalConfirmed",
    "answerUnavailable", "manualResearchStarted", "manualResearchNeeded",
    "chooseCandidate", "chooseResource", "authorizationChanged", "researchEnded",
    "indexDisabled", "indexPending", "indexError",
    "rowNotFound", "rowUniquenessUnknown", "fieldMissing", "fieldRejected",
    "valueUnclear", "anchorMissing", "anchorAmbiguous",
    "sourceFacts", "workspaceMaterials", "modelAnalysis", "coverageDetails", "noSources",
    "analysisRejected", "analysisUnavailable", "insufficientEvidence", "noEvidence",
    "corpusEmpty", "corpusUnavailable", "corpusExpired", "corpusTimedOut",
  ]) }),
  z.object({ code: z.enum(["rowAmbiguous", "locateLimited", "referenceOnly", "candidateRejected", "selectedResourceCount"]), count: z.number() }),
  z.object({ code: z.enum(["chooseField", "fieldAmbiguous"]), fields: z.array(z.string()) }),
  z.object({ code: z.literal("valueMismatch"), value: z.string() }),
  z.object({ code: z.literal("anchorProposal"), field: z.string() }),
  z.object({ code: z.literal("partialCoverage"), scanned: z.number(), total: z.number() }),
  z.object({
    code: z.literal("droppedProposals"),
    fields: z.array(z.object({ field: z.string(), reason: z.enum(["unknown-field", "ambiguous-label", "non-editable"]) })),
  }),
  z.object({ code: z.enum(["forged", "cite_not_allowed", "unsupported_quote"]), handle: z.number() }),
]);

export const AiReplyPartSchema = z.union([z.string(), AiReplyNoticeSchema]);
export type AiReplyNotice = z.infer<typeof AiReplyNoticeSchema>;
export type AiReplyPart = z.infer<typeof AiReplyPartSchema>;
