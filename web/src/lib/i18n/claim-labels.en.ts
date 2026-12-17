import type { ClaimLabels } from "./claim-labels.zh";

const progress = {
  submitted: "Submitted",
  accepted: "Accepted",
  needs_info: "Supplement requested",
  under_review: "Under review",
  decision_published: "Decision published",
  objected: "Objected",
  litigation_pending: "Claim confirmation lawsuit pending",
  final: "Confirmed",
};

export const claimLabelsEn = {
  identity: { ending: "ID ending in " },
  attachment: {
    contract: "Contract or agreement", statement: "Statement or claim details",
    judgment: "Court document", invoice: "Invoice or receipt", other: "Other material",
  },
  nature: {
    ordinary: "Ordinary claim", employee: "Employee claim", secured: "Secured claim",
    construction_priority: "Priority claim for construction payments", tax: "Tax claim",
    subordinated: "Subordinated claim", other: "Other",
  },
  progress,
  event: { ...progress, creditor_reply: "Creditor supplement reply" },
  objection: {
    pending: "Pending review", upheld: "Original decision upheld", adjusted: "Adjusted",
    litigation_pending: "Claim confirmation lawsuit pending", withdrawn: "Withdrawn",
  },
  employee: { draft: "Draft", publicized: "Published", objected: "Objected", confirmed: "Confirmed" },
  fee: { unpaid: "Unpaid", waived: "Waived", paid: "Paid" },
  submission: {
    draft: "Draft", submitted: "Submitted", needs_info: "Supplement requested",
    confirmed: "Confirmed", rejected: "Unconfirmed", closed: "Closed",
  },
  roles: { creditor: "You", administrator: "Administrator" },
} satisfies ClaimLabels;
