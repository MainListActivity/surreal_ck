import { claimLabelsEn } from "./claim-labels.en";
import { claimLabelsZh, type ClaimLabels } from "./claim-labels.zh";
import type { Locale } from "./locale";
import { claimIdentityHint, type ClaimProgressStage, type PublicClaimsScheduleEntry } from "@surreal-ck/shared/claims-portal";

export { claimProgressActorKey } from "./claim-labels.zh";
export const claimLabels: Record<Locale, ClaimLabels> = { zh: claimLabelsZh, en: claimLabelsEn };

// Keep the shared masking policy for screen text and accessible names alike.
export function localizedClaimIdentityHint(language: Locale, value: string | null | undefined): string | null {
  const masked = claimIdentityHint(value);
  const prefix = claimLabels.zh.identity.ending;
  return masked?.startsWith(prefix) ? claimLabels[language].identity.ending + masked.slice(prefix.length) : masked;
}

export function publicScheduleStage(entry: Pick<PublicClaimsScheduleEntry, "stage" | "stageLabel">): ClaimProgressStage {
  if (entry.stage) return entry.stage;
  const keys = Object.keys(claimLabelsZh.progress) as ClaimProgressStage[];
  return keys.find((key) => claimLabelsZh.progress[key] === entry.stageLabel) ?? "submitted";
}
