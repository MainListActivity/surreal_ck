import type { AiContextSnapshot } from "@surreal-ck/shared";

export function outputLanguageGuidance(locale: AiContextSnapshot["uiLocale"]): string {
  const priority = "Follow any explicit output-language instruction in the user's request, even if it differs from the interface language. Keep quotations, citation titles, and identifiers in their original form.";
  const language = locale === "en" ? "English" : "Simplified Chinese";
  const source = locale ? "the interface language" : "the default when no interface language is provided";
  return `${priority} Only when the user has not specified an output language, consider ${language} (${source}) as a soft preference, not a requirement.`;
}
