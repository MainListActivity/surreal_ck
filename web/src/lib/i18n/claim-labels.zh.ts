import {
  CLAIM_ATTACHMENT_LABELS, CLAIM_NATURE_LABELS, CLAIM_OBJECTION_STATUS_LABELS, CLAIM_PROGRESS_EVENT_LABELS,
  CLAIM_PROGRESS_LABELS, EMPLOYEE_CLAIM_PUBLICITY_LABELS, SUPPLEMENT_FEE_STATUS_LABELS,
  type ClaimProgressEvent,
} from "@surreal-ck/shared/claims-portal";

export const claimLabelsZh = {
  identity: { ending: "尾号 " },
  attachment: CLAIM_ATTACHMENT_LABELS,
  nature: CLAIM_NATURE_LABELS,
  progress: CLAIM_PROGRESS_LABELS,
  event: CLAIM_PROGRESS_EVENT_LABELS,
  objection: CLAIM_OBJECTION_STATUS_LABELS,
  employee: EMPLOYEE_CLAIM_PUBLICITY_LABELS,
  fee: SUPPLEMENT_FEE_STATUS_LABELS,
  submission: { draft: "草稿", submitted: "已提交", needs_info: "待补正", confirmed: "已确认", rejected: "不予确认", closed: "已关闭" },
  roles: { creditor: "本人", administrator: "管理人" },
};

export type ClaimLabels = {
  [Section in keyof typeof claimLabelsZh]: Record<keyof (typeof claimLabelsZh)[Section], string>;
};

export function claimProgressActorKey(actor: ClaimProgressEvent["actor"]): keyof ClaimLabels["roles"] {
  return actor === claimLabelsZh.roles.creditor ? "creditor" : "administrator";
}
