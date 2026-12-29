import type { WorkspaceMember } from "../../lib/members-data";

export function contactName(member: WorkspaceMember): string {
  return member.displayName?.trim() || member.email;
}

export function contactInitial(member: WorkspaceMember): string {
  return Array.from(contactName(member).trim())[0]?.toUpperCase() || "?";
}

/** Keep actual member identities distinct even when display names are equal. */
export function matchingContacts(members: readonly WorkspaceMember[], search: string): WorkspaceMember[] {
  const term = search.trim().toLowerCase();
  return members.filter(member => !term || contactName(member).toLowerCase().includes(term) || member.email.toLowerCase().includes(term));
}
