import { languagePickerZh } from "./language-picker.zh";

// Keep each language name in its own language.
export const languagePickerEn = {
  ...languagePickerZh,
  picker: "Language",
} satisfies typeof languagePickerZh;
