import type { TemplateCheckRulesMessages } from "./template-check-rules.zh";

export const templateCheckRulesEn = {
  title: "· Data check rules",
  versionHint: "Increment the version each time you make changes. Previous runs and findings are retained.",
  close: "Close",
  types: "Supported rule types",
  duplicate: "Potential duplicates",
  duplicateHint: "duplicate · Use 1–8 fields and a group threshold from 2 to 100. Records are never merged or deleted automatically.",
  reference: "Reference existence",
  referenceHint: "reference_exists · An unreadable target table is marked as unverified.",
  consistency: "Field consistency",
  consistencyHint: "consistency · Compare two template fields on the same record.",
  json: "Rule definitions (JSON)",
  rulesHint: "Use only the three structured types listed above. Tables, fields, thresholds, and explanations must come from this template. Scripts and queries are disabled.",
  cancel: "Cancel",
  saving: "Saving…",
  save: "Save rules",
  invalidJson: "Enter valid JSON for the rule definitions.",
  saveFailed: "Could not save the rules. Check their definitions and try again.",
} satisfies TemplateCheckRulesMessages;
