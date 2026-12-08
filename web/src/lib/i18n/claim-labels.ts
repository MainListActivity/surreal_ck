import { claimLabelsEn } from "./claim-labels.en";
import { claimLabelsZh, type ClaimLabels } from "./claim-labels.zh";
import type { Locale } from "./locale";
import type { ClaimProgressStage, PublicClaimsScheduleEntry } from "@surreal-ck/shared/claims-portal";

export { claimProgressActorKey } from "./claim-labels.zh";
export const claimLabels: Record<Locale, ClaimLabels> = { zh: claimLabelsZh, en: claimLabelsEn };

export function publicScheduleStage(entry: Pick<PublicClaimsScheduleEntry, "stage" | "stageLabel">): ClaimProgressStage {
  if (entry.stage) return entry.stage;
  const keys = Object.keys(claimLabelsZh.progress) as ClaimProgressStage[];
  return keys.find((key) => claimLabelsZh.progress[key] === entry.stageLabel) ?? "submitted";
}
