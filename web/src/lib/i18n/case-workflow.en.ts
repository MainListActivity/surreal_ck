import { caseProcedureEn } from "./case-procedure.en";
import type { CaseWorkflowMessages } from "./case-workflow.zh";

const number = new Intl.NumberFormat("en-US");

export const caseWorkflowEn = {
  procedure: caseProcedureEn,
  roster: { title: "Import creditor roster", hint: "Import the creditor roster and company ledger first. Issue filing links to known creditors and use the ledger to review their claims." },
  announce: { title: "Publish case notice", hint: "Publish the case and filing notice with the deadline and first creditors’ meeting details. Creditors can read it without signing in." },
  collect: { title: "Issue links and collect claims", hint: "Issue individual filing links to creditors on the roster and follow up before the deadline." },
  review: { title: "Review and reconcile claims", hint: "Compare claims, ledger entries, and recalculated amounts side by side. Record findings and request corrections." },
  meeting: { title: "Creditors’ meetings", hint: "Issue meeting passes from the roster, admit attendees, run votes, and archive the minutes." },
  current: "In progress",
  adminRequired: "Admin access required",
  rosterEmpty: "Not imported",
  importMore: "Import more",
  importRoster: "Import roster",
  announceEmpty: "Not published",
  manageAnnouncements: "Manage notices",
  draftAnnouncement: "Draft notice",
  issueLinks: "Issue filing links",
  openReconcile: "Open reconciliation",
  recalculate: "Recalculate interest",
  meetingEmpty: "Not scheduled",
  manageMeetings: "Manage meetings",
  scheduleMeeting: "Schedule meeting",
  rosterCount: (n: number) => `${number.format(n)} ${n === 1 ? "creditor" : "creditors"}`,
  announced: (n: number, deadline: string | null | undefined) => `${number.format(n)} ${n === 1 ? "notice" : "notices"} · Deadline: ${deadline ?? "TBD"}`,
  submitted: (n: number, needsInfo: number) => `${number.format(n)} submitted${needsInfo > 0 ? ` · ${number.format(needsInfo)} need more information` : ""}`,
  reviewCounts: (pending: number, published: number) => `${number.format(pending)} pending · ${number.format(published)} published`,
  openMeetings: (n: number) => `${number.format(n)} not closed`,
  heldMeetings: (n: number) => `${number.format(n)} held`,
} satisfies CaseWorkflowMessages;
