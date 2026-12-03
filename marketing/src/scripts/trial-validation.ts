// 试用 / 早期体验申请表单的校验：规则与 server/src/routes/trial-request.ts 的 zod schema 对齐，
// 按页面语言给出提示，替代浏览器原生提示。中文文案保持原样，默认使用中文。

export type TrialField = "organization" | "name" | "contact" | "scenes";

export interface TrialDraft {
  organization: string;
  name: string;
  contact: string;
  scenes: readonly string[];
}

export type TrialErrors = Partial<Record<TrialField, string>>;

export const TRIAL_FIELD_ORDER: readonly TrialField[] = ["organization", "name", "contact", "scenes"];

const CONTACT_MIN_LENGTH = 3;

export interface TrialMessages {
  readonly labels: Readonly<Record<TrialField, string>>;
  readonly organization: string;
  readonly name: string;
  readonly contact: string;
  readonly contactTooShort: (min: number) => string;
  readonly scenes: string;
  readonly summary: (labels: readonly string[]) => string;
}

export const TRIAL_MESSAGES = {
  zh: {
    labels: { organization: "机构名称", name: "联系人", contact: "联系方式", scenes: "使用场景" },
    organization: "请填写机构名称。",
    name: "请填写联系人。",
    contact: "请填写联系方式（电话或邮箱）。",
    contactTooShort: (min: number) => `联系方式至少需要 ${min} 个字符。`,
    scenes: "请至少选择一种使用场景。",
    summary: (labels: readonly string[]) => `请补全以下信息：${labels.join("、")}。`,
  },
  en: {
    labels: { organization: "Organization", name: "Contact person", contact: "Email or phone", scenes: "Use cases" },
    organization: "Please enter your organization's name.",
    name: "Please enter a contact person.",
    contact: "Please enter an email address or phone number.",
    contactTooShort: (min: number) => `Contact details must be at least ${min} characters.`,
    scenes: "Please choose at least one use case.",
    summary: (labels: readonly string[]) => `Please complete: ${labels.join(", ")}.`,
  },
} as const satisfies Record<"zh" | "en", TrialMessages>;

export const TRIAL_FIELD_LABELS: Readonly<Record<TrialField, string>> = TRIAL_MESSAGES.zh.labels;

export function validateTrialDraft(draft: TrialDraft, messages: TrialMessages = TRIAL_MESSAGES.zh): TrialErrors {
  const errors: TrialErrors = {};
  if (!draft.organization.trim()) errors.organization = messages.organization;
  if (!draft.name.trim()) errors.name = messages.name;
  const contact = draft.contact.trim();
  if (!contact) errors.contact = messages.contact;
  else if (contact.length < CONTACT_MIN_LENGTH) errors.contact = messages.contactTooShort(CONTACT_MIN_LENGTH);
  if (draft.scenes.length === 0) errors.scenes = messages.scenes;
  return errors;
}

export function invalidTrialFields(errors: TrialErrors): TrialField[] {
  return TRIAL_FIELD_ORDER.filter((field) => errors[field] !== undefined);
}

export function summarizeTrialErrors(errors: TrialErrors, messages: TrialMessages = TRIAL_MESSAGES.zh): string {
  const fields = invalidTrialFields(errors);
  if (fields.length === 0) return "";
  return messages.summary(fields.map((field) => messages.labels[field]));
}
