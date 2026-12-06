import type { ReorganizationGroupedSummary } from "@surreal-ck/shared/roster-polls";
import type { MeetingMessages } from "./meeting.zh";

export function groupedTallyText(grouped: ReorganizationGroupedSummary, copy: MeetingMessages["voting"]): string {
  switch (grouped.status) {
    case "basis_insufficient": return copy.groupedBasis;
    case "all_passed": return copy.allPassed;
    case "all_failed": return copy.allFailed;
    case "partial_failed": return copy.partialFailed(grouped.groups
      .filter(group => group.status === "failed").map(group => copy.groups[group.key]).join(", "));
  }
}
