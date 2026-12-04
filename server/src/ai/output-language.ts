import type { AiContextSnapshot } from "@surreal-ck/shared";

export function outputLanguageGuidance(locale: AiContextSnapshot["uiLocale"]): string {
  const priority = "Follow any explicit output-language instruction in the user's request, even if it differs from the interface language. Keep quotations, citation titles, and identifiers in their original form.";
  if (!locale) return priority;

  const language = locale === "en" ? "English" : "Simplified Chinese";
  return `${priority} Only when the user has not specified an output language, consider ${language} (the interface language) as a soft preference, not a requirement.`;
}
