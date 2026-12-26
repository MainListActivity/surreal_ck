import { claimsImportEn } from "./i18n/claims-import.en";

// 名册英文模板与界面共用实际字段文案；只扩展名册，不影响用户自定义表。
export const ROSTER_FIELD_KEYS = ["subject_type", "name", "identity_code", "contact_name", "contact_channel"] as const;
export const ROSTER_EN_EXPECTED_HEADERS = ROSTER_FIELD_KEYS.map((key) => claimsImportEn.fieldLabels[key]);

const alternateHeaders: Record<typeof ROSTER_FIELD_KEYS[number], readonly string[]> = {
  subject_type: ["Subject type", "Creditor subject type", "subject_type"],
  name: ["Creditor name"],
  identity_code: ["Identity code", "Unique identification code", "identity_code"],
  contact_name: ["Contact name", "contact_name"],
  contact_channel: ["Contact channel", "contact_channel"],
};

export const ROSTER_EN_FIELD_ALIASES: Record<string, readonly string[]> = Object.fromEntries(
  ROSTER_FIELD_KEYS.map((key) => [key, [claimsImportEn.fieldLabels[key], ...alternateHeaders[key]]]),
);

export function rosterEnglishHeaderAliases(tableName: string | undefined, field: string): readonly string[] {
  return tableName === "creditor_roster" && Object.hasOwn(ROSTER_EN_FIELD_ALIASES, field)
    ? ROSTER_EN_FIELD_ALIASES[field] : [];
}
