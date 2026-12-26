import type { Locale } from "./i18n/locale";

// Display only: these are distinct existing stored enum values, not new values or conversions.
const creditorTypes = {
  zh: { enterprise: "企业", person: "个人", individual: "自然人" },
  en: { enterprise: "Organization", person: "Person", individual: "Individual" },
} as const;

export function professionalOptionLabel(table: string | undefined, key: string | undefined, value: string, locale: Locale): string {
  if (table !== "creditor_roster" || key !== "subject_type") return value;
  const labels = creditorTypes[locale];
  return Object.hasOwn(labels, value) ? labels[value as keyof typeof labels] : value;
}
