// 申请试用表单的中文校验：规则与 server/src/routes/trial-request.ts 的 zod schema 对齐，
// 替代浏览器原生英文提示（如 “Please fill out this field.”）。

export type TrialField = "organization" | "name" | "contact" | "scenes";

export interface TrialDraft {
  organization: string;
  name: string;
  contact: string;
  scenes: readonly string[];
}

export type TrialErrors = Partial<Record<TrialField, string>>;

export const TRIAL_FIELD_ORDER: readonly TrialField[] = ["organization", "name", "contact", "scenes"];

export const TRIAL_FIELD_LABELS: Readonly<Record<TrialField, string>> = {
  organization: "机构名称",
  name: "联系人",
  contact: "联系方式",
  scenes: "使用场景",
};

const CONTACT_MIN_LENGTH = 3;

export function validateTrialDraft(draft: TrialDraft): TrialErrors {
  const errors: TrialErrors = {};
  if (!draft.organization.trim()) errors.organization = "请填写机构名称。";
  if (!draft.name.trim()) errors.name = "请填写联系人。";
  const contact = draft.contact.trim();
  if (!contact) errors.contact = "请填写联系方式（电话或邮箱）。";
  else if (contact.length < CONTACT_MIN_LENGTH) errors.contact = `联系方式至少需要 ${CONTACT_MIN_LENGTH} 个字符。`;
  if (draft.scenes.length === 0) errors.scenes = "请至少选择一种使用场景。";
  return errors;
}

export function invalidTrialFields(errors: TrialErrors): TrialField[] {
  return TRIAL_FIELD_ORDER.filter((field) => errors[field] !== undefined);
}

export function summarizeTrialErrors(errors: TrialErrors): string {
  const fields = invalidTrialFields(errors);
  if (fields.length === 0) return "";
  return `请补全以下信息：${fields.map((field) => TRIAL_FIELD_LABELS[field]).join("、")}。`;
}
