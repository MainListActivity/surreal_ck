import type { Locale } from "./i18n/locale";

/** 兼容存量 individual，只在展示与新录入边界统一口径，不更新已有记录。 */
const creditorTypes = {
  zh: { enterprise: "企业", person: "个人", individual: "个人" },
  en: { enterprise: "Organization", person: "Person", individual: "Person" },
} as const;

export function isCreditorSubjectType(table: string | undefined, key: string | undefined): boolean {
  return table === "creditor_roster" && key === "subject_type";
}

export function professionalOptionLabel(table: string | undefined, key: string | undefined, value: string, locale: Locale): string {
  if (!isCreditorSubjectType(table, key)) return value;
  const labels = creditorTypes[locale];
  return Object.hasOwn(labels, value) ? labels[value as keyof typeof labels] : value;
}

export function professionalEntryOptions(table: string | undefined, key: string, options: readonly string[] | undefined): readonly string[] {
  return isCreditorSubjectType(table, key) ? ["enterprise", "person"] : options ?? [];
}

export function professionalEntryValue(table: string | undefined, key: string, value: string): string {
  return isCreditorSubjectType(table, key) && value === "individual" ? "person" : value;
}

// 保留旧筛选的精确匹配；避免两个外观相同、实则匹配不同旧值的菜单项。
export function professionalFilterOptionLabel(table: string | undefined, key: string, value: string, locale: Locale): string {
  const label = professionalOptionLabel(table, key, value, locale);
  if (isCreditorSubjectType(table, key) && value === "individual") {
    return locale === "zh" ? "个人（历史值）" : "Person (legacy value)";
  }
  return label;
}

export function parseCreditorSubjectType(raw: string): "enterprise" | "person" | null {
  const value = raw.trim().toLowerCase();
  if (["企业", "enterprise", "organization"].includes(value)) return "enterprise";
  if (["个人", "自然人", "person", "individual", "natural person", "natural-person"].includes(value)) return "person";
  return null;
}
