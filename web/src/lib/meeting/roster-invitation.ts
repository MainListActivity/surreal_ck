import type { RosterInvitation } from "./roster";

export function parseRosterInvitation(hash: string): RosterInvitation {
  const fragment = new URLSearchParams(hash.slice(1));
  const mode = fragment.get("check_mode");
  return {
    pass: fragment.get("pass") ?? "",
    checkLabel: fragment.get("check_label") ?? "",
    checkMode: mode === "suffix4" || mode === "full" ? mode : undefined,
  };
}
