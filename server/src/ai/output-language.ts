import type { AiContextSnapshot } from "@surreal-ck/shared";

export function outputLanguageGuidance(locale: AiContextSnapshot["uiLocale"]): string {
  const language = locale === "en" ? "English" : "Simplified Chinese";
  return [
    "Follow any explicit output-language instruction in the current original user request.",
    "Otherwise, respond in the language of the question or instruction in that request (for example, answer a question written in English in English).",
    `If the request has no clear language, default to ${language} based on the interface preference.`,
    "Determine language from the original request, independently of routed subtasks, earlier answers, product records, and source material.",
    "Keep quotations, citation titles, and identifiers in their original form. Preserve user-provided field values exactly.",
  ].join(" ");
}
